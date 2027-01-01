// Starting points for a policy, written for this dashboard. `owner` is the column that names
// the row's user, guessed from the table's columns.
export const ownerColumn = (columns) => ['user_id', 'owner_id', 'owner', 'author_id', 'created_by', 'id'].find((c) => columns.includes(c)) || 'user_id';

const quote = (name) => /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
const mine = (t) => `(select auth.uid()) = ${quote(ownerColumn(t.columns))}`;

export const POLICY_TEMPLATES = [
  { title: 'Everyone can read', command: 'select', roles: ['public'], using: () => 'true' },
  { title: 'Signed-in users can add rows', command: 'insert', roles: ['authenticated'], check: () => 'true' },
  { title: 'Users read their own rows', command: 'select', roles: ['authenticated'], using: mine },
  { title: 'Users add rows as themselves', command: 'insert', roles: ['authenticated'], check: mine },
  { title: 'Users change their own rows', command: 'update', roles: ['authenticated'], using: mine, check: mine },
  { title: 'Users delete their own rows', command: 'delete', roles: ['authenticated'], using: mine },
  { title: 'Read through a membership table', command: 'select', roles: ['authenticated'], using: () => `exists (
      select 1 from public.members m
      where m.group_id = group_id and m.user_id = (select auth.uid())
    )` },
  { title: 'Ask a security definer function', command: 'all', roles: ['authenticated'], using: () => '(select private.may_access())', check: () => '(select private.may_access())' },
  { title: 'Rows visible for one day', command: 'select', roles: ['public'], using: () => "created_at > now() - interval '24 hours'" },
  { title: 'Only one e-mail domain (restrictive)', command: 'all', roles: ['authenticated'], permissive: false, using: () => "(select auth.jwt() ->> 'email') like '%@example.com'" }
];
