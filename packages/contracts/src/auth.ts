import { z } from 'zod';

export const PlatformRoleSchema = z.enum([
  'SUPER_ADMIN',
  'TENANT_ADMIN',
  'VENDOR_OWNER',
  'VENDOR_STAFF',
  'CUSTOMER',
]);

export type PlatformRole = z.infer<typeof PlatformRoleSchema>;

/** JWT claims required by the platform control plane */
export const JwtClaimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().email().optional(),
  preferred_username: z.string().optional(),
  /** Tenant ID claim — required for tenant-scoped requests */
  tid: z.string().uuid().optional(),
  roles: z.array(PlatformRoleSchema).default([]),
  seller_id: z.string().uuid().optional(),
  iss: z.string().optional(),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  exp: z.number().optional(),
  iat: z.number().optional(),
});

export type JwtClaims = z.infer<typeof JwtClaimsSchema>;

export const AuthUserSchema = z.object({
  id: z.string().uuid(),
  sub: z.string(),
  email: z.string().email().optional(),
  displayName: z.string().optional(),
  tenantId: z.string().uuid().optional(),
  roles: z.array(PlatformRoleSchema),
  sellerId: z.string().uuid().optional(),
});

export type AuthUser = z.infer<typeof AuthUserSchema>;

export const ROLE_HIERARCHY: Record<PlatformRole, number> = {
  SUPER_ADMIN: 100,
  TENANT_ADMIN: 80,
  VENDOR_OWNER: 60,
  VENDOR_STAFF: 40,
  CUSTOMER: 10,
};

export function hasMinRole(roles: PlatformRole[], required: PlatformRole): boolean {
  const max = Math.max(0, ...roles.map((r) => ROLE_HIERARCHY[r] ?? 0));
  return max >= ROLE_HIERARCHY[required];
}
