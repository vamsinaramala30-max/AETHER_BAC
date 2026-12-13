import { authModuleRoutes } from '../modules/auth/auth.routes';

// Re-exported so /api/v1/auth, /api/auth and src/routes/index.ts share one router (V12).
export const authRoutes = authModuleRoutes;