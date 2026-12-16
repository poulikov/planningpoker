import { Router, Request, Response } from 'express';
import { prisma } from '../index';

const router = Router();

router.get('/task/:taskId', async (req: Request, res: Response) => {
  try {
    const task = await prisma.task.findUnique({
      where: { id: req.params.taskId },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const votesHidden = task.revealedAt === null && task.status !== 'completed';
    if (votesHidden) {
      const votes = await prisma.vote.findMany({
        where: { taskId: task.id },
        select: { participantId: true },
      });
      res.json(votes);
      return;
    }

    const votes = await prisma.vote.findMany({
      where: { taskId: task.id },
      include: {
        participant: true,
      },
    });
    res.json(votes);
  } catch (error) {
    console.error('Error fetching votes:', error);
    res.status(500).json({ error: 'Failed to fetch votes' });
  }
});

export default router;
