import { assertIntegrationTarget } from './integration-target'

// Runs before every integration test file: nothing is created anywhere if the
// target is production or unknown.
assertIntegrationTarget(process.env)
