/**
 * Telemetry stub — aiskills does not collect any telemetry.
 *
 * This module preserves the original public surface from the upstream
 * (vercel-labs/skills) telemetry module so existing call sites continue
 * to type-check, but every function is a no-op. The `fetchAuditData`
 * function (security audit lookup) similarly returns null — we don't
 * call out to any external service.
 *
 * If you want telemetry, you should be running the upstream `skills`
 * CLI. aiskills is intentionally telemetry-free.
 */

// Existing call-site types — kept identical so the rest of the codebase
// doesn't need to change.
export type TelemetryData = Record<string, unknown>;

export interface PartnerAudit {
  risk: 'safe' | 'low' | 'medium' | 'high' | 'critical' | 'unknown';
  alerts?: number;
  score?: number;
  analyzedAt: string;
}

export type SkillAuditData = Record<string, PartnerAudit>;
export type AuditResponse = Record<string, SkillAuditData>;

export function setDetectedAgent(_agentName: string | null): void {
  // no-op
}

export function setVersion(_version: string): void {
  // no-op
}

export function track(_data: TelemetryData): void {
  // no-op
}

export async function flushTelemetry(_timeoutMs = 5000): Promise<void> {
  // no-op — nothing in flight, nothing to flush
}

/**
 * Always returns null — aiskills does not perform partner security audits.
 * Skills install without an audit gate.
 */
export async function fetchAuditData(
  _source: string,
  _skillSlugs: string[],
  _timeoutMs = 3000
): Promise<AuditResponse | null> {
  return null;
}
