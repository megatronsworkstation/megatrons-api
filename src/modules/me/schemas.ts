import { z } from 'zod';
import { Email, Id, Timestamp, UserRole, UserStatus } from '../../http/schemas.js';

export const Name = z.string().trim().min(1).max(120);
export const Phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9 ()-]{7,20}$/, 'Invalid phone number');

export const Me = z
  .object({
    id: Id,
    name: z.string().nullable(),
    email: z.string(),
    emailVerifiedAt: Timestamp.nullable(),
    phone: z.string().nullable(),
    role: UserRole,
    status: UserStatus,
    profileComplete: z
      .boolean()
      .meta({ description: 'False until a name is set (§6.1 profile completion)' }),
    linkedProviders: z.array(z.enum(['GOOGLE', 'APPLE', 'EMAIL'])),
    createdAt: Timestamp,
  })
  .meta({ id: 'Me' });

export const UpdateMeBody = z
  .object({ name: Name.optional(), phone: Phone.nullable().optional() })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field');

export const ChangeEmailBody = z.object({ newEmail: Email });

export const ChallengeAck = z
  .object({
    challengeId: Id,
    expiresAt: Timestamp,
    resendAvailableAt: Timestamp,
  })
  .meta({ id: 'ChallengeAck', description: 'Identical for known and unknown addresses (§6.1)' });
