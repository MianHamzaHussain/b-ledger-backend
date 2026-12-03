import { z } from 'zod';
import { passwordProblem } from '../utils/passwordRule.js';

// Login accepts either an email or a phone as the identifier, plus a password.
export const loginSchema = z
  .object({
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    password: z.string().min(1, 'Password is required')
  })
  .refine(d => Boolean(d.email || d.phone), {
    message: 'Please provide an email or phone',
    path: ['email']
  });

export const forgotPasswordSchema = z.object({
  email: z.string().trim().min(1, 'Email is required')
});

// A NEW password meets `utils/passwordRule.js` (12 characters, not common); the controller adds the checks that need
// the person (not their email, phone or name). Older passwords keep working until they change.
const newPassword = z.string().superRefine((value, ctx) => {
  const problem = passwordProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

export const resetPasswordSchema = z.object({
  password: newPassword
});

// Self-service profile edit — only name/phone are user-editable (the controller
// whitelists these anyway; the schema makes the surface explicit).
export const updateDetailsSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  phone: z.string().trim().min(1, 'Phone is required').optional()
});

export const updatePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword
});
