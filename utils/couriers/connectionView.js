/**
 * A courier connection as the screens read it — never the saved key or token. Shared by the connection routes and the
 * Integrations list, so both show the same fields.
 */
export const connectionView = party => {
  const link = party.integration ?? {};
  return {
    provider: link.provider ?? null,
    isEnabled: Boolean(link.isEnabled),
    hasToken: Boolean(link.hasToken),
    accountNumber: link.accountNumber ?? null,
    serviceCode: link.serviceCode ?? null,
    pickupAddressCode: link.pickupAddressCode ?? null,
    pickupAddressLabel: link.pickupAddressLabel ?? null,
    lastCheckedAt: link.lastCheckedAt ?? null,
    lastError: link.lastError ?? null,
    autoConfirm: Boolean(link.autoConfirm),
    recordPayments: Boolean(link.recordPayments),
    adoptTyped: link.adoptTyped !== false,
    extraTaxChoice: link.extraTaxChoice ?? 'owed',
    // TCS: which service, when the token ends, whether it was refused, the label — never the token itself.
    environment: link.environment ?? (link.provider === 'tcs' ? 'live' : null),
    tokenExpiresAt: link.tokenExpiresAt ?? null,
    needsReconnect: Boolean(link.needsReconnect),
    labelType: link.labelType ?? null
  };
};
