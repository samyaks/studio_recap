// One cleanup for studio names, shared by checkout, checkout-status and the webhook, so the name on the
// session, the name in the email and the name the page unlocks are always the same, and so are the codes.
export const MAX_NAME = 120;

// Control characters and bidirectional overrides become spaces; runs of spaces collapse.
export function cleanName(v) {
  return String(v || '').replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Test-mode payments (card 4242...) only give codes when ALLOW_TEST_CODES is "1". Codes are signed with the
// real key, so a test checkout on the live site, or on a preview deployment, would otherwise be a free unlock.
export function testCodesAllowed(env) {
  return String((env && env.ALLOW_TEST_CODES) || '').trim() === '1';
}
