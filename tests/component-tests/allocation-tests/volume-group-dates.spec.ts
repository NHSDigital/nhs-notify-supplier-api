import { randomUUID } from "node:crypto";
import test, { expect } from "@playwright/test";
import {
  getLetterVariantConfigFromDb,
  getVariantsForAllocation,
  updateSupplierAllocation,
  updateVolumeGroupData,
} from "tests/helpers/allocation-helper";
import { pollQueueForLetterEvent } from "tests/helpers/aws-queue-helper";
import { createPreparedV1Event } from "tests/helpers/event-fixtures";
import { logger } from "tests/helpers/pino-logger";
import { sendSnsEvent } from "tests/helpers/send-sns-event";

// Every test here changes the start or end date of the same volume group (the one used by
// letter variant notify-standard). Running them in one file, one at a time, stops one test's
// dates leaking into another's allocation or making its conditional restore fail.
test.describe.configure({ mode: "default" });

const dayInMs = 24 * 60 * 60 * 1000;
const isoDate = (offsetMs: number) =>
  new Date(Date.now() + offsetMs).toISOString().split("T")[0];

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

test.describe("Volume Group Date Tests", () => {
  test.setTimeout(180_000); // 3 minutes for long running polling

  test("Verify that supplier with zero target percentage is handled correctly", async () => {
    const letterVariant = getVariantsForAllocation(8);
    const domainId = `Zero-Percentage-${randomUUID()}`;
    const { volumeGroupId } = await getLetterVariantConfigFromDb(letterVariant);

    // ensure volume group is valid.
    const pastStartDate = isoDate(-dayInMs);
    const futureEnd = isoDate(dayInMs);

    const restores: (() => Promise<unknown>)[] = [];
    try {
      const start = await updateVolumeGroupData(
        volumeGroupId,
        pastStartDate,
        "startDate",
      );
      restores.push(() =>
        updateVolumeGroupData(volumeGroupId, start, "startDate", pastStartDate),
      );
      const end = await updateVolumeGroupData(
        volumeGroupId,
        futureEnd,
        "endDate",
      );
      restores.push(() =>
        updateVolumeGroupData(volumeGroupId, end, "endDate", futureEnd),
      );
      const percentage = await updateSupplierAllocation(
        "supplier1",
        volumeGroupId,
        0,
      );
      restores.push(() =>
        updateSupplierAllocation("supplier1", volumeGroupId, percentage, 0),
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

  for (const { dateOffsetMs, fieldToUpdate, testName } of [
    {
      testName:
        "Verify that letters are placed on a DLQ when volumeGroup is not active",
      fieldToUpdate: "startDate",
      dateOffsetMs: dayInMs, // move start date to future
    },
    {
      testName:
        "Verify that letters are placed on a DLQ when volumeGroup is no longer active",
      fieldToUpdate: "endDate",
      dateOffsetMs: -2 * dayInMs, // move end date to past
    },
  ]) {
    test(testName, async () => {
      const domainId = `${fieldToUpdate}-${randomUUID()}`;
      const letterVariant = getVariantsForAllocation(8);
      const { volumeGroupId } =
        await getLetterVariantConfigFromDb(letterVariant);
      logger.info(`Testing volumeGroup with ${fieldToUpdate}: ${domainId}`);

      const targetDate = isoDate(dateOffsetMs);
      const originalDate = await updateVolumeGroupData(
        volumeGroupId,
        targetDate,
        fieldToUpdate,
      );
      try {
        const preparedEvent = createPreparedV1Event({
          domainId,
          letterVariantId: letterVariant,
        });

        const response = await sendSnsEvent(preparedEvent);
        expect(response.MessageId).toBeTruthy();

        await pollQueueForLetterEvent("supplier-allocator-dlq", domainId);
      } finally {
        await updateVolumeGroupData(
          volumeGroupId,
          originalDate,
          fieldToUpdate,
          targetDate,
        );
      }
    });
  }
});
