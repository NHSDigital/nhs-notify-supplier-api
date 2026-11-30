import {
  LetterVariant,
  PackSpecification,
  Supplier,
  SupplierAllocation,
  SupplierPack,
  VolumeGroup,
} from "@nhsdigital/nhs-notify-event-schemas-supplier-config";

import { Deps } from "../config/deps";
import LogRefs from "../config/log-references";
import { MinimumLetterEvent } from "../../../common/types";
import SupplierConfigValidationError from "../errors/supplier-config-validation-error";
import RejectedError from "../errors/rejected-error";

export async function getVariantDetails(
  variantId: string,
  deps: Deps,
): Promise<LetterVariant> {
  const variantDetails: LetterVariant =
    await deps.supplierConfigRepo.getLetterVariant(variantId);

  if (variantDetails && variantDetails.status !== "PROD") {
    deps.logger.error({
      logRef: LogRefs.INACTIVE_LETTER_VARIANT.code,
      description: LogRefs.INACTIVE_LETTER_VARIANT.description,
      variantId,
      status: variantDetails.status,
    });
    throw new SupplierConfigValidationError(
      `Letter variant with id ${variantId} is not active`,
    );
  }

  return variantDetails;
}

export async function getVolumeGroupDetails(
  groupId: string,
  deps: Deps,
): Promise<VolumeGroup> {
  const groupDetails: VolumeGroup =
    await deps.supplierConfigRepo.getVolumeGroup(groupId);

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date();
  endOfDay.setHours(23, 59, 59, 999);

  if (
    groupDetails.status === "PROD" &&
    new Date(groupDetails.startDate) < endOfDay &&
    (!groupDetails.endDate || new Date(groupDetails.endDate) >= startOfDay)
  ) {
    return groupDetails;
  }

  deps.logger.error({
    logRef: LogRefs.INACTIVE_VOLUME_GROUP.code,
    description: LogRefs.INACTIVE_VOLUME_GROUP.description,
    groupId,
    status: groupDetails.status,
    startDate: groupDetails.startDate,
    endDate: groupDetails.endDate,
  });
  throw new SupplierConfigValidationError(
    `Volume group with id ${groupId} is not active`,
  );
}

export async function getSupplierAllocationsForVolumeGroup(
  groupId: string,
  deps: Deps,
  supplierId?: string,
): Promise<SupplierAllocation[]> {
  const allocations =
    await deps.supplierConfigRepo.getSupplierAllocationsForVolumeGroup(groupId);

  if (supplierId) {
    const filteredAllocations = allocations.filter(
      (alloc) => alloc.supplier === supplierId,
    );
    if (filteredAllocations.length === 0) {
      deps.logger.error({
        logRef: LogRefs.NO_SUPPLIER_ALLOCATIONS.code,
        description: LogRefs.NO_SUPPLIER_ALLOCATIONS.description,
        groupId,
        supplierId,
      });
      throw new SupplierConfigValidationError(
        `No supplier allocations found for variant supplier id ${supplierId} in volume group ${groupId}`,
      );
    }
    return filteredAllocations;
  }

  return allocations;
}

export async function getSupplierDetails(
  supplierIds: string[],
  deps: Deps,
): Promise<Supplier[]> {
  const supplierDetails: Supplier[] =
    await deps.supplierConfigRepo.getSuppliersDetails(supplierIds);

  if (Object.keys(supplierDetails).length === 0) {
    deps.logger.error({
      logRef: LogRefs.NO_SUPPLIER_DETAILS.code,
      description: LogRefs.NO_SUPPLIER_DETAILS.description,
      supplierIds,
    });
    throw new SupplierConfigValidationError(
      `No supplier details found for supplier ids ${supplierIds.join(", ")}`,
    );
  }
  // Log a warning if some supplier details are missing compared to allocations
  if (supplierIds.length !== supplierDetails.length) {
    const foundSupplierIds = new Set(supplierDetails.map((s) => s.id));
    const missingSupplierIds = supplierIds.filter(
      (id) => !foundSupplierIds.has(id),
    );
    deps.logger.warn({
      logRef: LogRefs.SUPPLIER_DETAILS_MISMATCH.code,
      description: LogRefs.SUPPLIER_DETAILS_MISMATCH.description,
      allocationsCount: supplierIds.length,
      detailsCount: supplierDetails.length,
      missingSuppliers: missingSupplierIds,
    });
  }
  const activeSuppliers = supplierDetails.filter((s) => s.status === "PROD");
  if (activeSuppliers.length === 0) {
    deps.logger.error({
      logRef: LogRefs.NO_ACTIVE_SUPPLIERS.code,
      description: LogRefs.NO_ACTIVE_SUPPLIERS.description,
      supplierIds,
    });
    throw new SupplierConfigValidationError(
      `No active suppliers found for supplier ids ${supplierIds.join(", ")}`,
    );
  }
  return activeSuppliers;
}

export async function getPreferredSupplierPacks(
  packSpecificationIds: string[],
  suppliers: Supplier[],
  deps: Deps,
): Promise<SupplierPack[]> {
  for (const packSpecId of packSpecificationIds) {
    const supplierPacks =
      await deps.supplierConfigRepo.getSupplierPacksForPackSpecification(
        packSpecId,
      );
    if (supplierPacks.length > 0) {
      const preferredPacks = supplierPacks.filter((pack) =>
        suppliers.some((supplier) => supplier.id === pack.supplierId),
      );
      if (preferredPacks.length > 0) {
        return preferredPacks;
      }
    }
  }
  deps.logger.error({
    logRef: LogRefs.NO_PREFERRED_SUPPLIER_PACKS.code,
    description: LogRefs.NO_PREFERRED_SUPPLIER_PACKS.description,
    packSpecificationIds,
    supplierIds: suppliers.map((s) => s.id),
  });
  throw new SupplierConfigValidationError(
    `No preferred supplier packs found for pack specification ids ${packSpecificationIds.join(", ")} and suppliers ${suppliers.map((s) => s.id).join(", ")}`,
  );
}

export async function getPackSpecification(
  packSpecId: string,
  deps: Deps,
): Promise<PackSpecification> {
  const packSpec =
    await deps.supplierConfigRepo.getPackSpecification(packSpecId);
  if (packSpec.status !== "PROD") {
    deps.logger.error({
      logRef: LogRefs.INACTIVE_PACK_SPECIFICATION.code,
      description: LogRefs.INACTIVE_PACK_SPECIFICATION.description,
      packSpecId,
      status: packSpec.status,
    });
    throw new SupplierConfigValidationError(
      `Pack specification with id ${packSpecId} is not active`,
    );
  }
  return packSpec;
}

export async function getSupplierPacks(
  packSpecificationId: string,
  deps: Deps,
): Promise<SupplierPack[]> {
  const supplierPacks =
    await deps.supplierConfigRepo.getSupplierPacksForPackSpecification(
      packSpecificationId,
    );
  return supplierPacks;
}

function evaluateContraint(
  actualValue: number,
  constraintValue: number,
  operator: string,
): boolean {
  switch (operator) {
    case "EQUALS": {
      return actualValue === constraintValue;
    }
    case "NOT_EQUALS": {
      return actualValue !== constraintValue;
    }
    case "GREATER_THAN": {
      return actualValue > constraintValue;
    }
    case "LESS_THAN": {
      return actualValue < constraintValue;
    }
    case "GREATER_THAN_OR_EQUAL": {
      return actualValue >= constraintValue;
    }
    case "LESS_THAN_OR_EQUAL": {
      return actualValue <= constraintValue;
    }
    default: {
      throw new SupplierConfigValidationError(
        `Unsupported operator ${operator} in pack specification constraints`,
      );
    }
  }
}

// This function is used to filter the pack specifications for a letter based on the letter data pages and pack specification constraints sheets

type ConstraintName = "sheets" | "sides";

type ViolatedConstraint = {
  constraint: ConstraintName;
  actualValue: number;
  constraintValue: number;
  operator: string;
};

function hasConstraint(constraint?: {
  value?: number;
  operator?: string;
}): constraint is { value: number; operator: string } {
  return constraint?.value !== undefined && constraint.operator !== undefined;
}

function getViolatedConstraints(
  pageCount: number,
  duplex: boolean | undefined,
  constraints?: {
    sheets?: { value?: number; operator?: string };
    sides?: { value?: number; operator?: string };
  },
): ViolatedConstraint[] {
  if (!constraints) {
    return [];
  }

  const violations: ViolatedConstraint[] = [];

  if (hasConstraint(constraints.sheets)) {
    const sheetCount = duplex ? Math.ceil(pageCount / 2) : pageCount;
    const passes = evaluateContraint(
      sheetCount,
      constraints.sheets.value,
      constraints.sheets.operator,
    );

    if (!passes) {
      violations.push({
        constraint: "sheets",
        actualValue: sheetCount,
        constraintValue: constraints.sheets.value,
        operator: constraints.sheets.operator,
      });
    }
  }

  if (hasConstraint(constraints.sides)) {
    const passes = evaluateContraint(
      pageCount,
      constraints.sides.value,
      constraints.sides.operator,
    );

    if (!passes) {
      violations.push({
        constraint: "sides",
        actualValue: pageCount,
        constraintValue: constraints.sides.value,
        operator: constraints.sides.operator,
      });
    }
  }

  return violations;
}

export async function filterPacksForLetter(
  letterEvent: MinimumLetterEvent,
  packSpecificationIds: string[],
  deps: Deps,
): Promise<string[]> {
  const { pageCount } = letterEvent.data;

  const evaluationResults = await Promise.all(
    packSpecificationIds.map(async (packSpecId) => {
      const packSpec =
        await deps.supplierConfigRepo.getPackSpecification(packSpecId);

      const violatedConstraints = getViolatedConstraints(
        pageCount,
        packSpec?.assembly?.duplex,
        packSpec.constraints,
      );

      if (violatedConstraints.length > 0) {
        deps.logger.info({
          logRef: LogRefs.FILTERED_PACK_SPECIFICATION.code,
          description: LogRefs.FILTERED_PACK_SPECIFICATION.description,
          domainId: letterEvent.data.domainId,
          packSpecId,
          pageCount,
          violatedConstraints,
        });
      }

      return { packSpecId, isValid: violatedConstraints.length === 0 };
    }),
  );

  const filteredPackIds = evaluationResults
    .filter((result) => result.isValid)
    .map((result) => result.packSpecId);

  if (filteredPackIds.length === 0) {
    deps.logger.error({
      logRef: LogRefs.NO_ELIGIBLE_PACK_SPECIFICATIONS.code,
      description: LogRefs.NO_ELIGIBLE_PACK_SPECIFICATIONS.description,
      letterVariantId: letterEvent.data.letterVariantId,
      packSpecificationIds,
    });
    throw new RejectedError(
      `No eligible pack specifications found for letter variant id ${letterEvent.data.letterVariantId} and pack specification ids ${packSpecificationIds.join(", ")}`,
    );
  }

  return filteredPackIds;
}
