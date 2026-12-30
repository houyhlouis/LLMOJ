import type { DataSource, EntityManager } from "typeorm";

import { AccessSnapshot, readOnce } from "./access-transaction";
import { UserPermissionRuleEntity } from "./user-permission-rule.entity";

import { UserPrivilegeEntity } from "../user/user-privilege.entity";

interface CapabilityRecords {
  rules: Map<string, boolean>;
  privileges: Set<string>;
}

// A snapshot owns its own reads, even when opened inside a request or on a reused manager.
const capabilities = new WeakMap<object, Map<number, Promise<CapabilityRecords>>>();

/** Both indexed existence checks returned false in the viewer's snapshot. */
export function rememberDefaultCapabilities(view: AccessSnapshot, userId: number) {
  const records: CapabilityRecords = { rules: new Map(), privileges: new Set() };
  capabilities.set(view, new Map([[userId, Promise.resolve(records)]]));
}

export function cachedCapabilities(scope: object, db: DataSource | EntityManager, userId: number) {
  let users = capabilities.get(scope);
  if (!users) {
    users = new Map();
    capabilities.set(scope, users);
  }
  return readOnce(users, userId, async () => {
    const [rules, privileges] = await Promise.all([
      db.getRepository(UserPermissionRuleEntity).findBy({ userId }),
      db.getRepository(UserPrivilegeEntity).findBy({ userId })
    ]);
    return {
      rules: new Map(rules.map(rule => [rule.permission, rule.allowed])),
      privileges: new Set<string>(privileges.map(privilege => privilege.privilegeType))
    };
  });
}

export function forgetCapabilities(scope: object, userId: number) {
  capabilities.get(scope)?.delete(userId);
}
