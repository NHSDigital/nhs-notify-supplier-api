export default {
  preset: "ts-jest",
  extensionsToTreatAsEsm: [".ts"],
  testEnvironment: "node",
  testMatch: ["**/*.test.ts"],
  coveragePathIgnorePatterns: ["/node_modules/", "__tests__"],
  testPathIgnorePatterns: ["/node_modules/", "/dist/"],
  moduleNameMapper: {
    "^tests/(.*)$": "<rootDir>/$1",
    "^lambdas/(.*)$": "<rootDir>/../lambdas/$1",
  },
  transform: {
    "^.+\\.ts$": ["ts-jest"],
    "^.+\\.(js|mjs)$": "babel-jest",
  },
  transformIgnorePatterns: [
    "/node_modules/(?!(?:@pact-foundation|https-proxy-agent|agent-base|proxy-agent-negotiate|proxy-from-env)/)",
  ],
};
