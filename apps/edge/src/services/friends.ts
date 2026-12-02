// Friendships, through PostgREST with the service-role key.
//
// On Render this table was the one thing Prisma owned (apps/api/prisma), which
// is why the API needed DATABASE_URL, a CA certificate and a boot-time database
// wait. The table is unchanged (project-docs/sql-queries/supabase-friendships.sql);
// only the client moved. Two Prisma behaviours are now explicit:
//   - `updated_at` is NOT NULL with no default (Prisma's @updatedAt filled it in
//     the client), so every insert and update sets it.
//   - Responses keep Prisma's camelCase shape (userId, friendId, createdAt,
//     updatedAt) and its millisecond timestamps, so the REST contract does not
//     change.
//
// The `or` filters below are PostgREST filter strings, so every value placed in
// one must be a UUID: a verified token's subject or a schema-checked id. The
// guard enforces that rather than trusting the caller.
import { ServiceUnavailableError } from './errors';
import type { AdminClient } from './supabase';

export type FriendshipStatus = 'pending' | 'accepted' | 'rejected';

export interface Friendship {
  id: number;
  userId: string;
  friendId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

interface FriendshipRow {
  id: number;
  user_id: string;
  friend_id: string;
  status: string;
  created_at: string;
  updated_at: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A value that may be placed inside a PostgREST `or` filter string. */
function filterId(id: string): string {
  if (!UUID.test(id)) throw new Error('A friendship filter takes UUIDs only');
  return id;
}

// PostgREST sends Postgres's text (`2026-11-22T10:11:12.123456+00:00`); Prisma
// sent a Date, which JSON wrote as `2026-11-22T10:11:12.123Z`. toISOString
// writes Render's form, dropping the microseconds as Prisma did.
const toFriendship = (r: FriendshipRow): Friendship => ({
  id: r.id,
  userId: r.user_id,
  friendId: r.friend_id,
  status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

/** Rows where `userId` is on either side. */
const eitherSide = (userId: string) => `user_id.eq.${filterId(userId)},friend_id.eq.${filterId(userId)}`;

export interface FriendsServiceOptions {
  client: () => Pick<AdminClient, 'from'> | null;
  now?: () => number;
}

export function createFriendsService({ client, now = Date.now }: FriendsServiceOptions) {
  function db() {
    const admin = client();
    // Prisma always had its own connection. Without the secret key nothing
    // here can work, and a friends list must not quietly read as empty.
    if (!admin) throw new ServiceUnavailableError('SUPABASE_SECRET_KEY is not configured');
    return admin;
  }

  function fail(what: string, error: { message: string }): never {
    throw new Error(`friendships ${what} failed: ${error.message}`);
  }

  return {
    /** Accepted friendships `userId` is part of, in either direction. */
    async listAccepted(userId: string): Promise<Friendship[]> {
      const { data, error } = await db().from('friendships').select('*').or(eitherSide(userId)).eq('status', 'accepted');
      if (error) fail('list', error);
      return ((data ?? []) as FriendshipRow[]).map(toFriendship);
    },

    /** Any friendship row between the two users, whoever sent it. */
    async findBetween(a: string, b: string): Promise<Friendship | null> {
      const filter = `and(user_id.eq.${filterId(a)},friend_id.eq.${filterId(b)}),and(user_id.eq.${filterId(b)},friend_id.eq.${filterId(a)})`;
      const { data, error } = await db().from('friendships').select('*').or(filter).limit(1);
      if (error) fail('lookup', error);
      const row = ((data ?? []) as FriendshipRow[])[0];
      return row ? toFriendship(row) : null;
    },

    /** Accepted friendships a user is part of (either direction). */
    async countAccepted(userId: string): Promise<number> {
      const { count, error } = await db()
        .from('friendships')
        .select('id', { count: 'exact', head: true })
        .or(eitherSide(userId))
        .eq('status', 'accepted');
      if (error) fail('count', error);
      return count ?? 0;
    },

    /** Requests `userId` sent that are still pending. */
    async countPendingOutgoing(userId: string): Promise<number> {
      const { count, error } = await db()
        .from('friendships')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('status', 'pending');
      if (error) fail('count', error);
      return count ?? 0;
    },

    async create(userId: string, friendId: string): Promise<Friendship> {
      const { data, error } = await db()
        .from('friendships')
        .insert({ user_id: userId, friend_id: friendId, status: 'pending', updated_at: new Date(now()).toISOString() })
        .select('*')
        .single();
      if (error) fail('insert', error);
      return toFriendship(data as FriendshipRow);
    },

    /** The request with this id that was sent TO `userId`, or null. */
    async findIncoming(id: number, userId: string): Promise<Friendship | null> {
      const { data, error } = await db()
        .from('friendships')
        .select('*')
        .eq('id', id)
        .eq('friend_id', userId)
        .maybeSingle();
      if (error) fail('lookup', error);
      return data ? toFriendship(data as FriendshipRow) : null;
    },

    async setStatus(id: number, status: FriendshipStatus): Promise<Friendship> {
      const { data, error } = await db()
        .from('friendships')
        .update({ status, updated_at: new Date(now()).toISOString() })
        .eq('id', id)
        .select('*')
        .single();
      if (error) fail('update', error);
      return toFriendship(data as FriendshipRow);
    },

    /** Deletes the friendship with this id if `userId` is on either side of it. */
    async remove(id: number, userId: string): Promise<void> {
      const { error } = await db().from('friendships').delete().eq('id', id).or(eitherSide(userId));
      if (error) fail('delete', error);
    },
  };
}

export type FriendsService = ReturnType<typeof createFriendsService>;
