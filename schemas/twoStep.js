import { z } from 'zod';

const ticket = z.string().length(43, 'Sign in again');
// Unknown keys are dropped, not refused: `protect` stamps `createdBy` on every signed-in POST.
const code = z.string().trim().min(6, 'Enter the code').max(11, 'That code is not right');

export const verifyTwoStepSchema = z.object({ ticket, code });
export const setupTwoStepSchema = z.object({ ticket });
export const finishTwoStepSchema = z.object({ ticket, code });
export const backupCodesSchema = z.object({ code });
export const disableTwoStepSchema = z.object({
  password: z.string().min(1, 'Enter your password'),
  code
});
export const securitySettingsSchema = z.object({ requireTwoStep: z.boolean() });
