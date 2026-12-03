/**
 * The rule for a NEW password (set, reset or changed). Passwords chosen before it keep working — they are only asked to
 * meet it the next time they change. Long beats complicated: twelve characters of anything, nothing guessable from the
 * person, and none of the passwords every attacker tries first.
 */
export const PASSWORD_MIN = 12;

const COMMON = new Set([
  '123456789012',
  '1234567890123',
  'qwertyuiopas',
  'qwerty123456',
  'password1234',
  'password@123',
  'passwordpassword',
  'abcdefghijkl',
  'abc123456789',
  'iloveyou1234',
  'admin1234567',
  'pakistan1234',
  'pakistan@123',
  'bledger12345',
  'welcome12345'
]);

/** Short reasons, said to the person as they are. `null` when the password is fine. */
export const passwordProblem = (password, { email, phone, name } = {}) => {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    return `Password must be at least ${PASSWORD_MIN} characters`;
  }
  const plain = password.toLowerCase();
  if (new Set(plain).size <= 2) return 'Use more than one or two different characters';
  if (COMMON.has(plain)) return 'That password is too common — choose another';

  const digits = plain.replace(/\D/g, '');
  const local = typeof email === 'string' ? email.toLowerCase().split('@')[0] : '';
  if (local.length >= 4 && plain.includes(local)) return 'Do not use your email in the password';
  const phoneDigits = typeof phone === 'string' ? phone.replace(/\D/g, '').slice(-7) : '';
  if (phoneDigits.length === 7 && digits.includes(phoneDigits)) {
    return 'Do not use your phone number in the password';
  }
  const firstName = typeof name === 'string' ? name.toLowerCase().trim().split(/\s+/)[0] : '';
  // The name, perhaps repeated, with only digits or symbols around it ("Hamza@2026", "hamzahamza!!").
  const letters = plain.replace(/[^a-z]/g, '');
  if (
    firstName.length >= 4 &&
    letters.includes(firstName) &&
    letters.split(firstName).join('') === ''
  ) {
    return 'Do not use your name as the password';
  }
  return null;
};
