import { createHash } from "node:crypto";

/** 正文指纹（sha256）：资料判定落库的正文版本标识——正文未变（指纹一致）才复用判定，正文变更自动重判。 */
export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
