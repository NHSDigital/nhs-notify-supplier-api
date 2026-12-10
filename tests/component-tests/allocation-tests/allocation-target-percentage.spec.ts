import { randomUUID } from "node:crypto";
import test, { expect } from "@playwright/test";
import {
  getAllocationLogForDomainId,
  getLetterVariantConfigFromDb,
  getSupplierFromSupplierPack,
  getVariantsForAllocation,
  updateSupplierAllocation,
  updateVolumeGroupData,
} from "tests/helpers/allocation-helper";
import { pollQueueForLetterEvent } from "tests/helpers/aws-queue-helper";
import { createPreparedV1Event } from "tests/helpers/event-fixtures";
import { getLettersFromSupplierTable } from "tests/helpers/generate-fetch-test-data";
import { sendSnsEvent } from "tests/helpers/send-sns-event";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";

const testLetterIds: string[] = [];

test.afterEach(() => releaseTestLetters(testLetterIds.splice(0)));

async function restoreConfiguration(restores: (() => Promise<unknown>)[]) {
  const results = await Promise.allSettled(
    restores.map((restore) => restore()),
  );
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map(({ reason }) => reason),
      "Could not restore allocation test configuration",
    );
  }
}

test.describe("Allocation Target Percentage Tests", () => {
  test.setTimeout(180_000); // 3 minutes for long running polling
  test("Verify that supplier with zero target percentage is handled correctly", async () => {
    const letterVariant = getVariantsForAllocation(8);
    const domainId = `Zero-Percentage-${randomUUID()}`;
    const letterVariantConfig =
      await getLetterVariantConfigFromDb(letterVariant);
    const volGroupId = letterVariantConfig.volumeGroupId;

    // ensure volume group is valid.
    const [pastStartDate] = new Date(Date.now() - 1000 * 60 * 60 * 24)
      .toISOString()
      .split("T");

    const [futureEnd] = new Date(Date.now() + 1000 * 60 * 60 * 24)
      .toISOString()
      .split("T");

    const restores: (() => Promise<unknown>)[] = [];
    try {
      const start = await updateVolumeGroupData(
        volGroupId,
        pastStartDate,
        "startDate",
      );
      restores.push(() =>
        updateVolumeGroupData(volGroupId, start, "startDate", pastStartDate),
      );
      const end = await updateVolumeGroupData(volGroupId, futureEnd, "endDate");
      restores.push(() =>
        updateVolumeGroupData(volGroupId, end, "endDate", futureEnd),
      );
      const percentage = await updateSupplierAllocation(
        "supplier1",
        volGroupId,
        0,
      );
      restores.push(() =>
        updateSupplierAllocation("supplier1", volGroupId, percentage, 0),
      );
      const preparedEvent = createPreparedV1Event({
        domainId,
        letterVariantId: letterVariant,
      });

      const response = await sendSnsEvent(preparedEvent);
      expect(response.MessageId).toBeTruthy();

      await pollQueueForLetterEvent("supplier-allocator-dlq", domainId);
    } finally {
      await restoreConfiguration(restores);
    }
  });

  test("Verify that supplier with less than 100 target percentage is handled correctly", async () => {
    const letterVariant = getVariantsForAllocation(5);
    const domainId = `Less-Than-100-Percentage-${randomUUID()}`;
    testLetterIds.push(domainId);

    const letterVariantConfig =
      await getLetterVariantConfigFromDb(letterVariant);
    const volGroupId = letterVariantConfig.volumeGroupId;
    const [packSpecificationId] = letterVariantConfig.packSpecificationIds;

    // update target percentage
    const [supplier] = await getSupplierFromSupplierPack(packSpecificationId);

    const previousPercentage = await updateSupplierAllocation(
      supplier,
      volGroupId,
      50,
    );
    try {
      const preparedEvent = createPreparedV1Event({
        domainId,
        letterVariantId: letterVariant,
      });

      const response = await sendSnsEvent(preparedEvent);
      expect(response.MessageId).toBeTruthy();

      const allocationLog = await getAllocationLogForDomainId(domainId);
      const lettersInDb = await getLettersFromSupplierTable(
        allocationLog.msg?.allocationDetails?.supplierSpec?.supplierId!,
        domainId,
        "PENDING",
      );

      expect(lettersInDb.supplierId).toBe(
        allocationLog.msg?.allocationDetails?.supplierSpec?.supplierId,
      );
    } finally {
      await updateSupplierAllocation(
        supplier,
        volGroupId,
        previousPercentage,
        50,
      );
    }
  });
});
