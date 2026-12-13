import { z } from 'zod';

const ticket = z.string().length(43, 'Sign in again');
const code = z.string().trim().min(6, 'Enter the code').max(11, 'That code is not right');

export const verifyTwoStepSchema = z.object({ ticket, code }).strict();
export const setupTwoStepSchema = z.object({ ticket }).strict();
export const finishTwoStepSchema = z.object({ ticket, code }).strict();
export const backupCodesSchema = z.object({ code }).passthrough();
export const disableTwoStepSchema = z
  .object({ password: z.string().min(1, 'Enter your password'), code })
  .passthrough();
export const securitySettingsSchema = z.object({ requireTwoStep: z.boolean() }).passthrough();
