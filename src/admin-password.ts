// Prints ADMIN_PASSWORD_HASH and a fresh ADMIN_TOTP_SECRET for .env. The password itself is never stored.
//   npm run admin-password
import { createInterface } from 'node:readline/promises';
import { hashPassword, newTotpSecret } from './auth.ts';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const pw = await rl.question('Admin password (14+ characters): ');
rl.close();
if (pw.length < 14) {
  console.error('Use at least 14 characters.');
  process.exit(1);
}
const secret = newTotpSecret();
console.log(`ADMIN_PASSWORD_HASH=${hashPassword(pw)}`);
console.log(`ADMIN_TOTP_SECRET=${secret}`);
console.log(`\nAdd the code to an authenticator app (Google Authenticator, 2FAS, Aegis):\n  key ${secret}\n  or otpauth://totp/RushMeal:admin?secret=${secret}&issuer=RushMeal`);
