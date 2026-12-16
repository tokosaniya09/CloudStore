import { db } from '../db.js';
import { User } from '../types.js';

export class AuthService {
  public getUserById(userId: string): User | undefined {
    return db.users.get(userId);
  }
}

export const authService = new AuthService();
