import createDependenciesContainer from "./handler/deps";
import createHandler from "./handler/populate-accessible-breaches";

// eslint-disable-next-line import-x/prefer-default-export
export const populateAccessibleBreachesHandler = createHandler(
  createDependenciesContainer(),
);
