import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../index';
import { z } from 'zod';
import { authorActionRateLimitOptions } from '../utils/authorRateLimit';

function authorizesSession(authorHeader: string | undefined, authorId: string): boolean {
  return Boolean(authorHeader) && authorHeader === authorId;
}

const router = Router();
const taskAuthorLimiter = rateLimit(authorActionRateLimitOptions());

const createTaskSchema = z.object({
  sessionId: z.string().uuid(),
  title: z.string().min(1, 'Task title is required'),
  description: z.string().optional(),
});

router.post('/', taskAuthorLimiter, async (req: Request, res: Response) => {
  try {
    const data = createTaskSchema.parse(req.body);
    const session = await prisma.session.findUnique({
      where: { id: data.sessionId },
    });
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!authorizesSession(req.get('X-Author-Id'), session.authorId)) {
      return res.status(403).json({ error: 'Only the session author can create tasks' });
    }

    const task = await prisma.task.create({
      data: {
        sessionId: data.sessionId,
        title: data.title,
        description: data.description,
      },
    });
    res.json(task);
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues });
    } else {
      console.error('Error creating task:', error);
      res.status(500).json({ error: 'Failed to create task' });
    }
  }
});

router.get('/:sessionId', async (req: Request, res: Response) => {
  try {
    const tasks = await prisma.task.findMany({
      where: { sessionId: req.params.sessionId },
      orderBy: { createdAt: 'asc' },
    });
    res.json(tasks);
  } catch (error) {
    console.error('Error fetching tasks:', error);
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

router.patch('/:id', taskAuthorLimiter, async (req: Request, res: Response) => {
  try {
    const task = await prisma.task.findUnique({
      where: { id: req.params.id },
    });
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const session = await prisma.session.findUnique({
      where: { id: task.sessionId },
    });
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!authorizesSession(req.get('X-Author-Id'), session.authorId)) {
      return res.status(403).json({ error: 'Only the session author can update tasks' });
    }

    const { status, storyPoints } = req.body;
    const updated = await prisma.task.update({
      where: { id: task.id },
      data: {
        status,
        storyPoints,
      },
    });
    res.json(updated);
  } catch (error) {
    console.error('Error updating task:', error);
    res.status(500).json({ error: 'Failed to update task' });
  }
});

export default router;
