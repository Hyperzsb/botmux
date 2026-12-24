/** Partitions understood by the platform credential grant and the identity route. */
import type { ByteCloudUserSite } from '../utils/bytecloud-sites.js';

export const BYTEDCLI_OVERSEAS_REGIONS = ['i18n', 'i18nbd', 'tx'] as const;
export type BytedcliOverseasRegion = typeof BYTEDCLI_OVERSEAS_REGIONS[number];
export type BytedcliGrantRegion = BytedcliOverseasRegion | 'cn';

/** Credential partition each ByteCloud site's JWT must claim. */
export const BYTECLOUD_USER_SITE_JWT_REGION: Readonly<Record<ByteCloudUserSite, BytedcliGrantRegion>> = Object.freeze({
  cn: 'cn',
  'i18n-tt': 'i18n',
  'i18n-bd': 'i18nbd',
  'eu-ttp': 'i18n',
  'us-ttp': 'tx',
});

export function isBytedcliOverseasRegion(value: unknown): value is BytedcliOverseasRegion {
  return (BYTEDCLI_OVERSEAS_REGIONS as readonly unknown[]).includes(value);
}

/** Default ByteCloud demand or a specific partition for one CLI invocation. */
export type BytedcliIdentityRegion = 'default' | BytedcliGrantRegion;

export function isBytedcliIdentityRegion(value: unknown): value is BytedcliIdentityRegion {
  return value === 'default' || value === 'cn' || isBytedcliOverseasRegion(value);
}

export const BYTEDCLI_REGION_STATES = ['minted', 'pending', 'not_authorized', 'reauth_required', 'failed'] as const;
export type BytedcliRegionState = typeof BYTEDCLI_REGION_STATES[number];
export type BytedcliRegionStates = Partial<Record<BytedcliGrantRegion, BytedcliRegionState>>;

/** Daemon-only terminal state after the per-region retry budget is exhausted.
 *  Kept outside the wire whitelist so a platform cannot invent this state. */
export type BytedcliPublishedRegionState = BytedcliRegionState | 'retry_exhausted';
export type BytedcliPublishedRegionStates = Partial<Record<BytedcliGrantRegion, BytedcliPublishedRegionState>>;
