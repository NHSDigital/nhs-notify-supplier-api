import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type UpdateCommandOutput,
} from "@aws-sdk/lib-dynamodb";
import { logger } from "tests/helpers/pino-logger";
import { envName } from "tests/constants/api-constants";
import {
  pollAllocatorLogWithOptions,
  pollSupplierAllocatorLogForAllocationDetails,
  pollSupplierAllocatorLogForExceededDailyCapacity,
  pollSupplierAllocatorLogForResolvedSpec,
} from "./aws-cloudwatch-helper";

const ddb = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddb);

export const AllocationTestVariantMap: Record<string, number> = {
  "notify-standard-test1": 1,
  "client1-campaign1": 2,
  "notify-standard-colour": 3,
  "client1-campaign2": 4,
  "notify-first-test": 5,
  "client1-campaign8": 6,
  "client1-campaign7": 7,
  "notify-standard": 8,
};

export function getVariantsForAllocation(testCase: number) {
  const variants = Object.keys(AllocationTestVariantMap).filter(
    // eslint-disable-next-line security/detect-object-injection
    (variant) => AllocationTestVariantMap[variant] === testCase,
  );
  if (variants.length === 0) {
    throw new Error(`No variants found with testCase ${testCase}`);
  }
  return variants[0];
}

export type SupplierAllocatorLog = {
  msg?: {
    allocationDetails?: {
      supplierSpec?: {
        supplierId?: string;
        specId?: string;
        billingId?: string;
      };
      allocationStatus?: {
        status?: "PENDING" | "REJECTED";
        reasonCode?: string;
      };
    };
  };
};

type PackSpecificationLog = {
  description: string;
  packSpecId?: string;
  pageCount?: number;
  constraintValue?: number;
  constraintOperator?: string;
};

export type PackErrorLog = {
  description: string;
  letterVariantId?: string;
  packSpecificationIds?: string[];
};

export type SupplierFactorEntry = {
  supplierId: string;
  factor: number;
};

export type SupplierFactorLog = {
  description: string;
  supplierFactors?: SupplierFactorEntry[];
};

export type AllocationLogOptions = {
  startTimeMs?: number;
  extraPatterns?: string[];
};

export type AllocatedSuppliersLogEntry = {
  id: string;
  name: string;
  channelType: string;
  dailyCapacity: number;
  status: string;
};

export type FetchedSupplierLog = {
  supplierAllocationIds?: string[];
  allocatedSuppliers?: AllocatedSuppliersLogEntry[];
  allSuppliersForPack?: string[];
  supplierForPackWithCapacity?: string[];
  selectedSupplierId?: string;
};

type LetterVariantConfig = {
  id: string;
  status: "DRAFT" | "INT" | "PROD" | "DISABLED";
  packSpecificationIds: string[];
  constraints: {
    blackCoveragePercentage: Record<string, number>;
    deliveryDays: Record<string, number>;
    sides: Record<string, number>;
    sheets: Record<string, number>;
  };
  volumeGroupId: string;
};

type DailyAllocationConfig = {
  id: string;
  date: string;
  allocations: Record<string, number>;
};

type OverallAllocationConfig = {
  id: string;
  volumeGroup: string;
  allocations: Record<string, number>;
};

export type SupplierDailyCapacityExceededLog = {
  level?: string;
  timestamp?: string;
  pid?: number;
  hostname?: string;
  description?: string;
  supplierId?: string;
  allocated?: number;
  dailyCapacity?: number;
};

const getSupplierConfigTableName = (): string =>
  process.env.SUPPLIER_CONFIG_TABLE_NAME ??
  `nhs-${envName}-supapi-supplier-config`;

const getSupplierQuotasTableName = (): string =>
  process.env.SUPPLIER_QUOTAS_TABLE_NAME ??
  `nhs-${envName}-supapi-supplier-quotas`;

// Must match the supplier allocator, which keys daily allocations by the Europe/London date
export const getAllocationDate = (): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(
    new Date(),
  );

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    error instanceof Error && error.name === "ConditionalCheckFailedException"
  );
}

class AllocationNotFoundError extends Error {}

export async function getAllocationLogForDomainId(
  domainId: string,
): Promise<SupplierAllocatorLog> {
  const message = await pollSupplierAllocatorLogForResolvedSpec(domainId);
  const supplierAllocatorLog = JSON.parse(message) as SupplierAllocatorLog;

  return supplierAllocatorLog;
}

export async function getAllocationDetailsForDomainId(
  domainId: string,
): Promise<FetchedSupplierLog> {
  const message = await pollSupplierAllocatorLogForAllocationDetails(domainId);
  const fetchedSupplierLog = JSON.parse(message) as FetchedSupplierLog;

  return fetchedSupplierLog;
}

export async function getAllocationLog<
  TLog extends { description: string } = PackSpecificationLog,
>(description: string, options?: AllocationLogOptions): Promise<TLog> {
  const message = await pollAllocatorLogWithOptions(description, options);
  const allocationLog = JSON.parse(message) as TLog;
  logger.info(`Log found: ${JSON.stringify(allocationLog)}`);
  return allocationLog;
}

export async function getExceededDailyCapacityLog(
  supplierId: string,
): Promise<SupplierDailyCapacityExceededLog> {
  const message =
    await pollSupplierAllocatorLogForExceededDailyCapacity(supplierId);
  return JSON.parse(message) as SupplierDailyCapacityExceededLog;
}

export async function getLetterVariantConfigFromDb(
  letterVariantId: string,
): Promise<LetterVariantConfig> {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: getSupplierConfigTableName(),
      Key: {
        pk: "ENTITY#letter-variant",
        sk: `ID#${letterVariantId}`,
      },
    }),
  );

  if (!Item) {
    throw new Error(
      `Letter variant config was not found in supplier config table for id ${letterVariantId}`,
    );
  }

  return Item as LetterVariantConfig;
}

export async function seedTestLetterVariant(
  sourceVariantId: string,
  variantId: string,
  status: LetterVariantConfig["status"],
): Promise<void> {
  const sourceVariant = await getLetterVariantConfigFromDb(sourceVariantId);

  await docClient.send(
    new PutCommand({
      TableName: getSupplierConfigTableName(),
      Item: {
        ...sourceVariant,
        pk: "ENTITY#letter-variant",
        sk: `ID#${variantId}`,
        id: variantId,
        status,
      },
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );
}

export async function deleteTestLetterVariant(
  variantId: string,
): Promise<void> {
  await docClient.send(
    new DeleteCommand({
      TableName: getSupplierConfigTableName(),
      Key: {
        pk: "ENTITY#letter-variant",
        sk: `ID#${variantId}`,
      },
    }),
  );
}

export async function getLetterDailyAllocationFromDb(
  allocationDate: string = getAllocationDate(),
): Promise<DailyAllocationConfig> {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: getSupplierQuotasTableName(),
      ConsistentRead: true,
      Key: {
        pk: "ENTITY#daily-allocation",
        sk: `ID#${allocationDate}`,
      },
    }),
  );

  if (!Item) {
    throw new AllocationNotFoundError(
      `Letter daily allocation was not found in supplier quotas table for date ${allocationDate}`,
    );
  }

  return Item as DailyAllocationConfig;
}

export async function getOverallAllocationFromDb(
  volumeGroupId: string,
): Promise<OverallAllocationConfig> {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: getSupplierQuotasTableName(),
      ConsistentRead: true,
      Key: {
        pk: "ENTITY#overall-allocation",
        sk: `ID#${volumeGroupId}`,
      },
    }),
  );

  if (!Item) {
    throw new AllocationNotFoundError(
      `Overall allocation was not found in supplier quotas table for volume group ${volumeGroupId}`,
    );
  }

  return Item as OverallAllocationConfig;
}

export async function seedLetterDailyAllocation(
  allocations: Record<string, number>,
  allocationDate: string = getAllocationDate(),
): Promise<DailyAllocationConfig> {
  const now = new Date().toISOString();
  const item: DailyAllocationConfig & {
    pk: string;
    sk: string;
    createdAt: string;
    updatedAt: string;
  } = {
    pk: "ENTITY#daily-allocation",
    sk: `ID#${allocationDate}`,
    id: `ID#${allocationDate}`,
    date: allocationDate,
    allocations,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: getSupplierQuotasTableName(),
      Item: item,
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );

  return item;
}

export async function seedOverallAllocation(
  allocations: Record<string, number>,
  volumeGroupId: string,
): Promise<OverallAllocationConfig> {
  const now = new Date().toISOString();
  const item: OverallAllocationConfig & {
    pk: string;
    sk: string;
    createdAt: string;
    updatedAt: string;
  } = {
    pk: "ENTITY#overall-allocation",
    sk: `ID#${volumeGroupId}`,
    id: volumeGroupId,
    volumeGroup: volumeGroupId,
    allocations,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: getSupplierQuotasTableName(),
      Item: item,
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );

  return item;
}

export async function getOrSeedLetterDailyAllocationFromDb(
  defaultAllocations: Record<string, number>,
  allocationDate: string = getAllocationDate(),
): Promise<DailyAllocationConfig> {
  try {
    return await getLetterDailyAllocationFromDb(allocationDate);
  } catch (readError) {
    if (!(readError instanceof AllocationNotFoundError)) {
      throw readError;
    }
    try {
      return await seedLetterDailyAllocation(
        defaultAllocations,
        allocationDate,
      );
    } catch (error) {
      // Another test or the allocator created the row between our read and write
      if (isConditionalCheckFailed(error)) {
        return getLetterDailyAllocationFromDb(allocationDate);
      }
      throw error;
    }
  }
}

export async function getOrSeedOverallAllocationFromDb(
  defaultAllocations: Record<string, number>,
  volumeGroupId: string,
): Promise<OverallAllocationConfig> {
  try {
    return await getOverallAllocationFromDb(volumeGroupId);
  } catch (readError) {
    if (!(readError instanceof AllocationNotFoundError)) {
      throw readError;
    }
    try {
      return await seedOverallAllocation(defaultAllocations, volumeGroupId);
    } catch (error) {
      // Another test or the allocator created the row between our read and write
      if (isConditionalCheckFailed(error)) {
        return getOverallAllocationFromDb(volumeGroupId);
      }
      throw error;
    }
  }
}

export async function updateSupplierDailyAllocation(
  supplierId: string,
  allocation: number,
  allocationDate: string = getAllocationDate(),
): Promise<number> {
  const now = new Date().toISOString();

  const key = {
    pk: "ENTITY#daily-allocation",
    sk: `ID#${allocationDate}`,
  };

  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: getSupplierQuotasTableName(),
      Key: key,
      ReturnValues: "UPDATED_OLD",
      UpdateExpression: `
        SET
          allocations.#supplierId = :allocation,
          id = if_not_exists(id, :id),
          #date = if_not_exists(#date, :date),
          createdAt = if_not_exists(createdAt, :now),
          updatedAt = :now
      `,
      ExpressionAttributeNames: {
        "#supplierId": supplierId,
        "#date": "date",
      },
      ExpressionAttributeValues: {
        ":allocation": allocation,
        ":id": `ID#${allocationDate}`,
        ":date": allocationDate,
        ":now": now,
      },
    }),
  );
  return getPreviousSupplierAllocation(Attributes, supplierId);
}

function getPreviousSupplierAllocation(
  attributes: UpdateCommandOutput["Attributes"],
  supplierId: string,
): number {
  const { [supplierId]: previous = 0 } = (attributes?.allocations ??
    {}) as Partial<Record<string, number>>;
  return previous;
}

async function adjustSupplierAllocation(
  pk: string,
  rowId: string,
  supplierId: string,
  delta: number,
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: getSupplierQuotasTableName(),
      Key: {
        pk,
        sk: `ID#${rowId}`,
      },
      UpdateExpression:
        "SET allocations.#supplierId = if_not_exists(allocations.#supplierId, :zero) + :delta, updatedAt = :now",
      ExpressionAttributeNames: { "#supplierId": supplierId },
      ExpressionAttributeValues: {
        ":delta": delta,
        ":zero": 0,
        ":now": new Date().toISOString(),
      },
    }),
  );
}

export async function adjustSupplierDailyAllocation(
  supplierId: string,
  delta: number,
  allocationDate: string = getAllocationDate(),
): Promise<void> {
  await adjustSupplierAllocation(
    "ENTITY#daily-allocation",
    allocationDate,
    supplierId,
    delta,
  );
}

export async function adjustSupplierOverallAllocation(
  supplierId: string,
  delta: number,
  volumeGroupId: string,
): Promise<void> {
  await adjustSupplierAllocation(
    "ENTITY#overall-allocation",
    volumeGroupId,
    supplierId,
    delta,
  );
}

export async function updateSupplierOverallAllocation(
  supplierId: string,
  allocation: number,
  volumeGroupId: string,
): Promise<number> {
  const now = new Date().toISOString();

  const key = {
    pk: "ENTITY#overall-allocation",
    sk: `ID#${volumeGroupId}`,
  };

  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: getSupplierQuotasTableName(),
      Key: key,
      ReturnValues: "UPDATED_OLD",
      UpdateExpression: `
        SET
          allocations.#supplierId = :allocation,
          id = if_not_exists(id, :id),
          volumeGroup = if_not_exists(volumeGroup, :volumeGroup),
          createdAt = if_not_exists(createdAt, :now),
          updatedAt = :now
      `,
      ExpressionAttributeNames: {
        "#supplierId": supplierId,
      },
      ExpressionAttributeValues: {
        ":allocation": allocation,
        ":id": volumeGroupId,
        ":volumeGroup": volumeGroupId,
        ":now": now,
      },
    }),
  );
  return getPreviousSupplierAllocation(Attributes, supplierId);
}

export async function updateVolumeGroupData(
  volumeGroupId: string,
  targetDate: string | undefined,
  fieldName: string,
  expectedDate?: string,
): Promise<string | undefined> {
  if (fieldName !== "startDate" && fieldName !== "endDate") {
    throw new Error(`Unsupported volume group date field: ${fieldName}`);
  }
  const key = {
    pk: "ENTITY#volume-group",
    sk: `ID#${volumeGroupId}`,
  };

  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: getSupplierConfigTableName(),
      Key: key,
      UpdateExpression:
        targetDate === undefined
          ? "SET updatedAt = :updatedAt REMOVE #field"
          : "SET #field = :targetDate, updatedAt = :updatedAt",
      ExpressionAttributeNames: { "#field": fieldName },
      ExpressionAttributeValues: {
        ...(targetDate === undefined ? {} : { ":targetDate": targetDate }),
        ...(expectedDate === undefined ? {} : { ":expected": expectedDate }),
        ":dateType": "S",
        ":updatedAt": new Date().toISOString(),
      },
      ConditionExpression: `attribute_exists(pk) AND attribute_exists(sk) AND (attribute_not_exists(#field) OR attribute_type(#field, :dateType))${expectedDate === undefined ? "" : " AND #field = :expected"}`,
      ReturnValues: "ALL_OLD",
    }),
  );
  const previousDate =
    fieldName === "startDate" ? Attributes?.startDate : Attributes?.endDate;
  if (previousDate !== undefined && typeof previousDate !== "string") {
    throw new TypeError(`Invalid previous ${fieldName} for ${volumeGroupId}`);
  }
  return previousDate;
}

export async function getVolumeGroupData(volumeGroupId: string): Promise<any> {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: getSupplierConfigTableName(),
      Key: {
        pk: "ENTITY#volume-group",
        sk: `ID#${volumeGroupId}`,
      },
    }),
  );

  if (!Item) {
    throw new Error(
      `Volume group data was not found in supplier config table for id ${volumeGroupId}`,
    );
  }

  return Item;
}

export async function updateSupplierAllocation(
  supplierId: string,
  volumeGroupId: string,
  allocation: number,
  expectedAllocation?: number,
): Promise<number> {
  const now = new Date().toISOString();
  const key = {
    pk: "ENTITY#supplier-allocation",
    sk: `ID#${supplierId}-${volumeGroupId}`,
  };

  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: getSupplierConfigTableName(),
      Key: key,
      UpdateExpression: `
        SET
          allocationPercentage = :allocationPercentage,
          updatedAt = :now
      `,
      ExpressionAttributeValues: {
        ":allocationPercentage": allocation,
        ":now": now,
        ":numberType": "N",
        ...(expectedAllocation === undefined
          ? {}
          : { ":expectedAllocation": expectedAllocation }),
      },
      ConditionExpression: `attribute_exists(pk) AND attribute_exists(sk) AND attribute_type(allocationPercentage, :numberType)${expectedAllocation === undefined ? "" : " AND allocationPercentage = :expectedAllocation"}`,
      ReturnValues: "ALL_OLD",
    }),
  );
  if (typeof Attributes?.allocationPercentage !== "number") {
    throw new TypeError(
      "Updated supplier allocation did not return its previous percentage",
    );
  }
  return Attributes.allocationPercentage;
}

export async function updateLetterVariantPackSpecs(
  letterVariantId: string,
  packSpecificationIds: string[],
) {
  const now = new Date().toISOString();
  const key = {
    pk: "ENTITY#letter-variant",
    sk: `ID#${letterVariantId}`,
  };
  await docClient.send(
    new UpdateCommand({
      TableName: getSupplierConfigTableName(),
      Key: key,
      UpdateExpression: `
          SET
            packSpecificationIds = :packSpecificationIds,
            updatedAt = :now
        `,
      ExpressionAttributeValues: {
        ":packSpecificationIds": packSpecificationIds,
        ":now": now,
      },
      ConditionExpression: "attribute_exists(pk) AND attribute_exists(sk)",
    }),
  );
}

export async function getSupplierFromSupplierPack(
  packSpecificationId: string,
): Promise<string[]> {
  const { Items } = await docClient.send(
    new QueryCommand({
      TableName: getSupplierConfigTableName(),
      IndexName: "packSpecificationId-index",
      KeyConditionExpression:
        "#pk = :pk AND #packSpecificationId = :packSpecificationId",
      FilterExpression: "#status = :status AND #approval = :approval",
      ExpressionAttributeNames: {
        "#pk": "pk",
        "#packSpecificationId": "packSpecificationId",
        "#status": "status",
        "#approval": "approval",
      },
      ExpressionAttributeValues: {
        ":pk": "ENTITY#supplier-pack",
        ":packSpecificationId": packSpecificationId,
        ":status": "PROD",
        ":approval": "APPROVED",
      },
    }),
  );

  if (!Items || Items.length === 0) {
    throw new Error(
      `No suppliers found for pack specification ${packSpecificationId}`,
    );
  }

  return Items.map((item) => String(item.supplierId));
}
