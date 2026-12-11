import { Badge, type Tone } from "./ui";

const STATUS: Record<string, { tone: Tone; label: string }> = {
  active: { tone: "info", label: "Active" },
  frozen: { tone: "neutral", label: "Frozen after revoke" },
  claimed: { tone: "success", label: "Fully claimed" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  revoked: { tone: "neutral", label: "Revoked" },
  unknown: { tone: "danger", label: "Unverified" },
  recorded: { tone: "neutral", label: "Recorded" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as const, label: status };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export const statusLabel = (status: string) => STATUS[status]?.label ?? status;
