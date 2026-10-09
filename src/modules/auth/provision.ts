import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { authAccounts, users } from '../../db/schema/index.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { lockAuthIdentity } from './locks.js';

/** Restricted seed-only operation. Public sign-in always creates a USER. */
export async function provisionBootstrapAdmin(db: Db, input: {
  email: string; name?: string; googleSubject?: string;
}): Promise<void> {
  const email = normalizeEmail(input.email);
  await db.transaction(async (tx) => {
    if (input.googleSubject) await lockAuthIdentity(tx, `GOOGLE:${input.googleSubject}`);
    await lockAuthIdentity(tx, `email:${email}`);
    const [existing] = await tx.select().from(users).where(eq(users.emailNormalized, email)).for('no key update');
    const [linked] = existing ? await tx.select().from(authAccounts).where(and(
      eq(authAccounts.userId, existing.id), eq(authAccounts.provider, 'GOOGLE'),
    )).limit(1) : [];
    if (!input.googleSubject && !linked) {
      throw new Error('Sign in with Google first, then run the admin seed. To provision an existing unlinked admin, set BOOTSTRAP_ADMIN_GOOGLE_SUB to its verified Google subject.');
    }
    if (input.googleSubject) {
      const [owner] = await tx.select().from(authAccounts).where(and(
        eq(authAccounts.provider, 'GOOGLE'), eq(authAccounts.providerAccountId, input.googleSubject),
      ));
      if (owner && owner.userId !== existing?.id) throw new Error('This Google subject is already linked to another user.');
    }
    const [admin] = await tx.insert(users).values({
      email: input.email, emailNormalized: email, name: input.name ?? 'Admin', type: 'ADMIN',
    }).onConflictDoUpdate({ target: users.emailNormalized, set: { type: 'ADMIN' } }).returning({ id: users.id });
    if (input.googleSubject) await tx.insert(authAccounts).values({
      userId: admin!.id, provider: 'GOOGLE', providerAccountId: input.googleSubject,
    }).onConflictDoNothing({ target: [authAccounts.provider, authAccounts.providerAccountId] });
  });
}
