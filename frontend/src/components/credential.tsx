import type { Credential } from "@contracts-library/meshjs";

import { demo } from "../lib/deployment";
import { shortHash } from "../lib/format";

/** "quorum_auth (2-of-3)" for the demo's organizational credential, else "Key …" / "Script …". */
export function credentialText(c: Credential | null): string {
  if (c === null) return "None";
  if (c.kind === "script" && c.hash === demo.scripts.quorumAuthHash) {
    return `quorum_auth script (${demo.operator.threshold}-of-${demo.operator.members.length} quorum)`;
  }
  return `${c.kind === "key" ? "Key" : "Script"} ${shortHash(c.hash, 8, 6)}`;
}

export function CredentialView({ value, mine }: { value: Credential | null; mine?: readonly string[] }) {
  const isMine = value?.kind === "key" && mine?.includes(value.hash);
  return (
    <span className="credential">
      <span className="mono" title={value?.hash}>
        {credentialText(value)}
      </span>
      {isMine && <span className="you">your wallet</span>}
    </span>
  );
}
