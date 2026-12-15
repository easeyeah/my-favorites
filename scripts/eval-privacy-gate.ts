/** 再导出 shared 闸，供 eval-ai 与进程级回归共用 */
export { mayRequestLlm, shouldBlockModelCall } from '../packages/shared/src/testing/eval-privacy-gate.ts'
