import { Server } from 'socket.io';
import { AuthenticatedSocket, SocketEvent } from './socketTypes';
import { SOCKET_ROOMS } from './socketEvents';
import { logger } from '../config';
import { db } from '../database/client';
import { isValidUuid } from '../auth/token-security';

type JoinAck = (result: { ok: boolean; error?: string }) => void;

const ADMIN_ROLES = new Set(['ADMIN', 'SUPERADMIN', 'SUPER_ADMIN']);

export class ProjectGateway {
  /** A project is joinable by members of its workspace (system admins match HTTP behaviour). */
  private async canJoin(userId: string, role: string | undefined, projectId: string): Promise<boolean> {
    const project = await db.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
        ...(role && ADMIN_ROLES.has(role)
          ? {}
          : { workspace: { members: { some: { userId } } } }),
      },
      select: { id: true },
    });
    return Boolean(project);
  }

  public registerHandlers(io: Server, socket: AuthenticatedSocket): void {
    socket.on(SocketEvent.JOIN_PROJECT, async (projectId: unknown, ack?: JoinAck) => {
      const userId = socket.user?.id;
      if (!userId || typeof projectId !== 'string' || !isValidUuid(projectId)) {
        ack?.({ ok: false, error: 'INVALID_PROJECT' });
        return;
      }

      try {
        if (!(await this.canJoin(userId, socket.user?.role, projectId))) {
          logger.warn(`Socket ${socket.id} denied project room ${projectId} for user ${userId}`);
          ack?.({ ok: false, error: 'FORBIDDEN_PROJECT' });
          return;
        }

        const room = SOCKET_ROOMS.project(projectId);
        socket.join(room);
        logger.info(`Socket ${socket.id} joined project room ${room}`);
        ack?.({ ok: true });
      } catch (error) {
        logger.error('Project room join failed:', error);
        ack?.({ ok: false, error: 'JOIN_FAILED' });
      }
    });

    socket.on(SocketEvent.LEAVE_PROJECT, (projectId: unknown) => {
      if (typeof projectId !== 'string' || !projectId) {
        return;
      }
      const room = SOCKET_ROOMS.project(projectId);
      socket.leave(room);
      logger.info(`Socket ${socket.id} left project room ${room}`);
    });
  }
}