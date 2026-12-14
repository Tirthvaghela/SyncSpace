import { Router } from 'express';
import { getBoards, getOneBoard, postBoard, postBoardTemplate, postList } from '../controllers/boardController.js';
import { postCard } from '../controllers/cardController.js';
import { deleteBoardViewRoute, getBoardViews, patchBoardView, postBoardView } from '../controllers/boardViewController.js';
import { deleteBoardViewer, getBoardViewers, putBoardViewer } from '../controllers/sharingController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/boards: creating and reading boards, adding cards and lists, and applying a
// template to an empty board, and the board's saved views.
const router = Router();
router.get('/', requireAuth, getBoards);
router.post('/', requireAuth, requireVerified, postBoard);
router.get('/:id', requireAuth, getOneBoard);
router.post('/:id/cards', requireAuth, requireVerified, postCard);
router.post('/:id/template', requireAuth, requireVerified, postBoardTemplate);
router.post('/:id/lists', requireAuth, requireVerified, postList);

// Sharing the board with Viewers: owners and admins only (sharingService.js).
router.get('/:id/viewers', requireAuth, getBoardViewers);
router.put('/:id/viewers/:userId', requireAuth, requireVerified, putBoardViewer);
router.delete('/:id/viewers/:userId', requireAuth, requireVerified, deleteBoardViewer);

// Saved views (filters and a view, personal or shared with the team): boardViewService.js.
router.get('/:id/views', requireAuth, getBoardViews);
router.post('/:id/views', requireAuth, requireVerified, postBoardView);
router.patch('/:id/views/:viewId', requireAuth, requireVerified, patchBoardView);
router.delete('/:id/views/:viewId', requireAuth, requireVerified, deleteBoardViewRoute);
export default router;
