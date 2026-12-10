import { PlatformRole } from '@platform/contracts';

export interface AuthenticatedUser {
  id: string;
  sub: string;
  email?: string;
  displayName?: string;
  tenantId?: string;
  roles: PlatformRole[];
  sellerId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}
