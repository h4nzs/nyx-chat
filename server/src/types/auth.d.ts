export interface AuthPayload {
  id: string;
  role?: string;
  deviceId?: string;
  jti?: string;
}

export type AuthJwtPayload = AuthPayload;
