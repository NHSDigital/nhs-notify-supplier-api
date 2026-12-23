import {
  type TrinoContext,
  runParameterisedQueryOnTrino,
  runTrinoStatement,
  setupTrinoContainer,
} from "@internal/sql-test-helpers";
import buildAccessibleBreachesQuery from "../handler/accessible-breaches-query";

describe("buildAccessibleBreachesQuery", () => {
  let context: TrinoContext;

  beforeAll(async () => {
    context = await setupTrinoContainer();
    await runTrinoStatement(
      context,
      `CREATE TABLE letter_variants (
        id VARCHAR,
        volumegroupid VARCHAR,
        packspecificationids ARRAY(VARCHAR)
      )`,
    );
    await runTrinoStatement(
      context,
      `INSERT INTO letter_variants VALUES
        ('accessible-variant', 'accessible', ARRAY['shared-pack']),
        ('standard-variant', 'standard', ARRAY['shared-pack'])`,
    );
  }, 180_000);

  afterAll(async () => {
    await context?.container.stop();
  });

  beforeEach(async () => {
    await runTrinoStatement(
      context,
      `CREATE TABLE subscription_events (message VARCHAR)`,
    );
    await runTrinoStatement(
      context,
      `CREATE TABLE events (
        domainid VARCHAR,
        supplierid VARCHAR,
        specificationid VARCHAR,
        status VARCHAR,
        campaignid VARCHAR,
        clientid VARCHAR,
        time VARCHAR,
        __year VARCHAR,
        __month VARCHAR,
        __day VARCHAR
      )`,
    );
  });

  afterEach(async () => {
    await runTrinoStatement(context, "DROP TABLE IF EXISTS events");
    await runTrinoStatement(
      context,
      "DROP TABLE IF EXISTS subscription_events",
    );
  });

  it("retains a historical supplier when its accessible letter is completed", async () => {
    await runTrinoStatement(
      context,
      `INSERT INTO subscription_events VALUES
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"completed","letterVariantId":"accessible-variant"}}')`,
    );
    await runTrinoStatement(
      context,
      `INSERT INTO events VALUES
        ('completed', 'former-supplier', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2026-03-20T07:00:00.000Z', '2026', '03', '20'),
        ('completed', 'former-supplier', NULL, 'DISPATCHED', 'campaign-a', 'client-a', '2026-03-25T07:00:00.000Z', '2026', '03', '25')`,
    );
    const query = buildAccessibleBreachesQuery(
      "events",
      "subscription_events",
      "letter_variants",
      new Date("2026-03-30T07:00:00.000Z"),
      7,
    );
    await expect(runParameterisedQueryOnTrino(context, query)).resolves.toEqual(
      [
        {
          supplierid: "former-supplier",
          campaignid: undefined,
          clientid: undefined,
          breach_count: "0",
          row_type: "supplier",
        },
      ],
    );
  }, 60_000);

  it("counts an accessible letter only after seven elapsed days", async () => {
    const now = new Date("2026-03-30T07:00:00.000Z");
    const query = buildAccessibleBreachesQuery(
      "events",
      "subscription_events",
      "letter_variants",
      now,
      7,
    );

    await runTrinoStatement(
      context,
      `INSERT INTO events VALUES
        ('older', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2026-03-23T06:59:59.999Z', '2026', '03', '23'),
        ('exact', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2026-03-23T07:00:00.000Z', '2026', '03', '23'),
        ('newer', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2026-03-23T07:00:00.001Z', '2026', '03', '23')`,
    );
    await runTrinoStatement(
      context,
      `INSERT INTO subscription_events VALUES
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"older","letterVariantId":"accessible-variant"}}'),
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"exact","letterVariantId":"accessible-variant"}}'),
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"newer","letterVariantId":"accessible-variant"}}')`,
    );

    expect(query.executionParameters).toEqual([
      "2026-03-23T07:00:00.000Z",
      "2026-03-30T07:00:00.000Z",
    ]);
    const rows = await runParameterisedQueryOnTrino(context, query);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          supplierid: "supplier-a",
          campaignid: "campaign-a",
          clientid: "client-a",
          breach_count: "1",
          row_type: "detail",
        },
        expect.objectContaining({
          supplierid: "supplier-a",
          row_type: "supplier",
        }),
      ]),
    );
  }, 60_000);

  it("counts only accessible variants and excludes every terminal status", async () => {
    const statuses = [
      "REJECTED",
      "FAILED",
      "CANCELLED",
      "FORWARDED",
      "DISPATCHED",
      "RETURNED",
      "DELIVERED",
    ];
    const letters = [
      { id: "accessible", variant: "accessible-variant" },
      { id: "standard", variant: "standard-variant" },
      ...statuses.map((status) => ({
        id: `terminal-${status}`,
        variant: "accessible-variant",
      })),
    ];

    await runTrinoStatement(
      context,
      `INSERT INTO subscription_events VALUES ${letters
        .map(
          ({ id, variant }) =>
            `('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"${id}","letterVariantId":"${variant}"}}')`,
        )
        .join(", ")}`,
    );
    await runTrinoStatement(
      context,
      `INSERT INTO events VALUES ${[
        ...letters.map(
          ({ id }) =>
            `('${id}', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2026-03-20T07:00:00.000Z', '2026', '03', '20')`,
        ),
        ...statuses.map(
          (status) =>
            `('terminal-${status}', 'supplier-a', NULL, '${status}', 'campaign-a', 'client-a', '2026-03-25T07:00:00.000Z', '2026', '03', '25')`,
        ),
        `('accessible', 'supplier-a', NULL, 'ACCEPTED', 'campaign-a', 'client-a', '2026-03-25T07:00:00.000Z', '2026', '03', '25')`,
      ].join(", ")}`,
    );

    const query = buildAccessibleBreachesQuery(
      "events",
      "subscription_events",
      "letter_variants",
      new Date("2026-03-30T07:00:00.000Z"),
      7,
    );
    const rows = await runParameterisedQueryOnTrino(context, query);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          supplierid: "supplier-a",
          campaignid: "campaign-a",
          clientid: "client-a",
          breach_count: "1",
          row_type: "detail",
        },
        expect.objectContaining({
          supplierid: "supplier-a",
          row_type: "supplier",
        }),
      ]),
    );
  }, 60_000);

  it("keeps older accessible breaches until they reach a terminal status", async () => {
    await runTrinoStatement(
      context,
      `INSERT INTO subscription_events VALUES
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"old-open","letterVariantId":"accessible-variant"}}'),
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"old-completed","letterVariantId":"accessible-variant"}}'),
        ('{"type":"uk.nhs.notify.letter-rendering.letter-request.prepared.v1","data":{"domainId":"future-completion","letterVariantId":"accessible-variant"}}')`,
    );
    await runTrinoStatement(
      context,
      `INSERT INTO events VALUES
        ('old-open', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2025-12-01T07:00:00.000Z', '2025', '12', '01'),
        ('old-completed', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2025-12-01T07:00:00.000Z', '2025', '12', '01'),
        ('old-completed', 'supplier-a', NULL, 'DISPATCHED', 'campaign-a', 'client-a', '2026-03-25T07:00:00.000Z', '2026', '03', '25'),
        ('future-completion', 'supplier-a', 'shared-pack', 'PENDING', 'campaign-a', 'client-a', '2025-12-01T07:00:00.000Z', '2025', '12', '01'),
        ('future-completion', 'supplier-a', NULL, 'DISPATCHED', 'campaign-a', 'client-a', '2026-03-31T07:00:00.000Z', '2026', '03', '31')`,
    );

    const query = buildAccessibleBreachesQuery(
      "events",
      "subscription_events",
      "letter_variants",
      new Date("2026-03-30T07:00:00.000Z"),
      7,
    );
    const rows = await runParameterisedQueryOnTrino(context, query);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          supplierid: "supplier-a",
          campaignid: "campaign-a",
          clientid: "client-a",
          breach_count: "2",
          row_type: "detail",
        },
        expect.objectContaining({
          supplierid: "supplier-a",
          row_type: "supplier",
        }),
      ]),
    );
  }, 60_000);
});
