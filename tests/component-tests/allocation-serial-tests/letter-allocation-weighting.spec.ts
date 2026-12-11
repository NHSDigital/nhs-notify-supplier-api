import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  SupplierFactorLog,
  adjustSupplierDailyAllocation,
  adjustSupplierOverallAllocation,
  getAllocationDate,
  getAllocationLog,
  getAllocationLogForDomainId,
  getLetterDailyAllocationFromDb,
  getLetterVariantConfigFromDb,
  getOrSeedLetterDailyAllocationFromDb,
  getOrSeedOverallAllocationFromDb,
  getOverallAllocationFromDb,
  getVariantsForAllocation,
  updateSupplierDailyAllocation,
  updateSupplierOverallAllocation,
} from "tests/helpers/allocation-helper";
import { createPreparedV1Event } from "tests/helpers/event-fixtures";
import { sendSnsEvent } from "tests/helpers/send-sns-event";
import {
  buildWeightingSnapshot,
  getLowestWeightingSupplier,
} from "tests/helpers/allocation-factor-helper";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";

const testLetterIds: string[] = [];

test.afterEach(() => releaseTestLetters(testLetterIds.splice(0)));

test.describe("Allocator Weighting Tests", () => {
  test.setTimeout(180_000);

  test("Verify weighting and lowest weighting supplier selection for multiple suppliers", async () => {
    const testStartedAt = Date.now();
    const allocationDate = getAllocationDate();
    const domainId = randomUUID();
    testLetterIds.push(domainId);
    const letterVariant = getVariantsForAllocation(4);
    const letterVariantConfig =
      await getLetterVariantConfigFromDb(letterVariant);
    const volGroupId = letterVariantConfig.volumeGroupId;
    const targetPercentages = {
      supplier3: 50,
      supplier4: 50,
    };

    await getOrSeedLetterDailyAllocationFromDb(
      { supplier3: 0, supplier4: 0 },
      allocationDate,
    );
    await getOrSeedOverallAllocationFromDb(
      {
        supplier3: 0,
        supplier4: 0,
      },
      volGroupId,
    );

    const seededOverall = {
      supplier3: 900,
      supplier4: 100,
    };

    const restoreCounters: (() => Promise<void>)[] = [];
    try {
      for (const [supplierId, seeded] of Object.entries(seededOverall)) {
        const oldDaily = await updateSupplierDailyAllocation(
          supplierId,
          0,
          allocationDate,
        );
        restoreCounters.push(() =>
          adjustSupplierDailyAllocation(supplierId, oldDaily, allocationDate),
        );

        const oldOverall = await updateSupplierOverallAllocation(
          supplierId,
          seeded,
          volGroupId,
        );
        restoreCounters.push(() =>
          adjustSupplierOverallAllocation(
            supplierId,
            oldOverall - seeded,
            volGroupId,
          ),
        );
      }

      const weightingSnapshot = buildWeightingSnapshot(
        seededOverall,
        targetPercentages,
      );
      const lowestWeightingSupplier =
        getLowestWeightingSupplier(weightingSnapshot);

      expect(weightingSnapshot.supplier3.allocatedVolume).toBe(900);
      expect(weightingSnapshot.supplier4.allocatedVolume).toBe(100);
      expect(weightingSnapshot.supplier3.allocatedPercentage).toBe(90);
      expect(weightingSnapshot.supplier4.allocatedPercentage).toBe(10);
      expect(lowestWeightingSupplier).toBe("supplier4");

      const preparedEvent = createPreparedV1Event({
        domainId,
        letterVariantId: letterVariant,
      });
      const response = await sendSnsEvent(preparedEvent);
      expect(response.MessageId).toBeTruthy();

      const supplierAllocatorLog = await getAllocationLogForDomainId(domainId);
      const supplierFactorLog = await getAllocationLog<SupplierFactorLog>(
        "Calculated supplier factors for allocation",
        {
          startTimeMs: testStartedAt,
          extraPatterns: [domainId],
        },
      );

      const selectedSupplierId =
        supplierAllocatorLog.msg?.allocationDetails?.supplierSpec?.supplierId;

      expect(selectedSupplierId).toBe(lowestWeightingSupplier);
      expect(weightingSnapshot.supplier3.weighting).toBe(
        supplierFactorLog.supplierFactors?.find(
          (factor) => factor.supplierId === "supplier3",
        )?.factor,
      );
      expect(weightingSnapshot.supplier4.weighting).toBe(
        supplierFactorLog.supplierFactors?.find(
          (factor) => factor.supplierId === "supplier4",
        )?.factor,
      );

      // The allocator saves the daily increment after the overall one.
      await expect
        .poll(
          async () => {
            const { allocations } =
              await getLetterDailyAllocationFromDb(allocationDate);
            return allocations.supplier4;
          },
          { timeout: 30_000 },
        )
        .toBeGreaterThanOrEqual(1);
      await expect
        .poll(
          async () => {
            const { allocations } =
              await getOverallAllocationFromDb(volGroupId);
            return allocations.supplier4;
          },
          { timeout: 30_000 },
        )
        .toBe(101);
      const updatedOverallAllocation =
        await getOverallAllocationFromDb(volGroupId);
      expect(updatedOverallAllocation.allocations.supplier3).toBe(900);
      expect(supplierFactorLog.description).toBe(
        "Calculated supplier factors for allocation",
      );
    } finally {
      await Promise.all(restoreCounters.map((restore) => restore()));
    }
  });
});
