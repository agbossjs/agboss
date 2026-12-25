/** The certificates of live judges (#1664), read by the CLI: `agboss eval certify` writes them, `agboss build` checks them. */
export {
  certificateProblemsOf,
  isDrift,
  type CertificateProblem,
} from "./reflection/certificate-check.js";
export {
  certifiedJudgeOf,
  type CertifiedJudge,
  type CertifyRequest,
} from "./reflection/certify.js";
export { isKebabCase } from "./flow/names.js";
export { isDeclarativeJudge } from "./components/judge-decorators.js";
