export function getHealth(req, res) {
  res.json({
    success: true,
    message: 'SyncSpace API is running',
    data: { status: 'ok', timestamp: new Date().toISOString() },
  });
}
