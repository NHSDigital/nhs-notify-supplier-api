import { PlaywrightTestConfig, defineConfig } from "@playwright/test";
import path from "node:path";
import baseConfig from "./playwright.base.config";
import { getReporters } from "./reporters";

const localConfig: PlaywrightTestConfig = {
  ...baseConfig,
  globalSetup: path.resolve(__dirname, "./global-setup.ts"),
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: getReporters("api-test"),
  projects: [
    {
      // GET /letters changes queue visibility. Each populated-list test uses its own
      // supplier from the letterQueue fixture, so the specs can run in parallel.
      name: "letter-list-tests",
      testDir: path.resolve(__dirname, "../component-tests/letter-list-tests"),
      testMatch: "**/*.spec.ts",
    },
    {
      name: "apiGateway-tests",
      testDir: path.resolve(__dirname, "../component-tests/apiGateway-tests"),
      testMatch: "**/*.spec.ts",
    },
    {
      name: "events-tests",
      testDir: path.resolve(__dirname, "../component-tests/events-tests"),
      testMatch: "**/*.spec.ts",
    },
    {
      name: "allocation-tests",
      testDir: path.resolve(__dirname, "../component-tests/allocation-tests"),
      testMatch: "**/*.spec.ts",
    },
    {
      // Specs that overwrite or assert exact supplier-quotas counters. They run one at a time,
      // after every project that sends letters through the allocator.
      name: "allocation-serial-tests",
      testDir: path.resolve(
        __dirname,
        "../component-tests/allocation-serial-tests",
      ),
      testMatch: "**/*.spec.ts",
      fullyParallel: false,
      workers: 1,
      dependencies: ["allocation-tests", "events-tests", "letter-list-tests"],
    },
  ],
};

export default defineConfig(localConfig);
