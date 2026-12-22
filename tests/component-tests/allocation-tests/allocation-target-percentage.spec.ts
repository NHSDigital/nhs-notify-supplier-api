import { randomUUID } from "node:crypto";
import test, { expect } from "@playwright/test";
import {
  getAllocationLogForDomainId,
  getLetterVariantConfigFromDb,
  getSupplierFromSupplierPack,
  getVariantsForAllocation,
  updateSupplierAllocation,
} from "tests/helpers/allocation-helper";
import { createPreparedV1Event } from "tests/helpers/event-fixtures";
import { getLettersFromSupplierTable } from "tests/helpers/generate-fetch-test-data";
import { sendSnsEvent } from "tests/helpers/send-sns-event";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";

const testLetterIds: string[] = [];

test.afterEach(() => releaseTestLetters(testLetterIds.splice(0)));

test.describe("Allocation Target Percentage Tests", () => {
  test.setTimeout(180_000); // 3 minutes for long running polling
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
