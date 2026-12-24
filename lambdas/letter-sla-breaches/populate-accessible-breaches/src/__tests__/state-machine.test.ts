import { readFileSync } from "node:fs";
import path from "node:path";

const apiDirectory = path.resolve(
  __dirname,
  "../../../../../infrastructure/terraform/components/api",
);
const definition = JSON.parse(
  readFileSync(
    path.resolve(apiDirectory, "resources/letter_sla_breaches.json"),
    "utf8",
  ),
);

describe("letter SLA breaches state machine", () => {
  it("only starts breach checks after the supplier cache reports success", () => {
    expect(definition.States.PopulateSupplierConfigCache).toMatchObject({
      Next: "CheckSupplierConfigCache",
      Output: {
        populateSupplierConfigCache: "{% $states.result.Payload %}",
      },
    });
    expect(definition.States.CheckSupplierConfigCache).toMatchObject({
      Type: "Choice",
      Choices: [
        {
          Condition:
            "{% $states.input.populateSupplierConfigCache.status = 'SUCCESS' %}",
          Next: "PopulateBreachesInParallel",
        },
      ],
      Default: "SupplierConfigCacheFailed",
    });
    expect(definition.States.SupplierConfigCacheFailed).toMatchObject({
      Type: "Fail",
      Error: "SupplierConfigCacheFailed",
    });
  });

  it("runs the accessible check alongside the existing checks", () => {
    const parallel = definition.States.PopulateBreachesInParallel;
    expect(
      parallel.Branches.map((branch: { StartAt: string }) => branch.StartAt),
    ).toEqual([
      "PopulateSamedayBreaches",
      "PopulateStandardBreaches",
      "PopulateUnallocatedBreaches",
      "PopulateAccessibleBreaches",
    ]);
    expect(
      parallel.Branches[3].States.PopulateAccessibleBreaches,
    ).toMatchObject({
      Type: "Task",
      Resource: "arn:aws:states:::lambda:invoke",
      Arguments: {
        FunctionName: expect.stringMatching(
          /^\$\{POPULATE_ACCESSIBLE_BREACHES_FUNCTION_ARN\}$/,
        ),
        Payload: { date: "{% $date %}" },
      },
      End: true,
    });
    expect(parallel.Output).toMatchObject({
      populateSamedayBreaches:
        "{% $states.result[0].populateSamedayBreaches %}",
      populateStandardBreaches:
        "{% $states.result[1].populateStandardBreaches %}",
      populateUnallocatedBreaches:
        "{% $states.result[2].populateUnallocatedBreaches %}",
      populateAccessibleBreaches:
        "{% $states.result[3].populateAccessibleBreaches %}",
    });
  });

  it("wires the accessible Lambda into the definition and invoke policy", () => {
    const stateMachine = readFileSync(
      path.resolve(apiDirectory, "sfn_state_machine_letter_sla_breaches.tf"),
      "utf8",
    );
    const policy = readFileSync(
      path.resolve(apiDirectory, "iam_role_policy_letter_sla_breaches.tf"),
      "utf8",
    );
    expect(stateMachine).toMatch(
      /POPULATE_ACCESSIBLE_BREACHES_FUNCTION_ARN\s*=\s*module\.populate_accessible_breaches\[0\]\.function_arn/,
    );
    expect(policy).toContain(
      "module.populate_accessible_breaches[0].function_arn",
    );
  });
});
