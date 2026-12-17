export {};

declare global {
  namespace Express {
    interface AuthenticatedIdentity {
      uid: string;
      email?: string;
    }

    interface Request {
      authenticatedUser?: AuthenticatedIdentity;
      organizationMembership?: import('../types.js').OrganizationMember;
    }
  }
}
