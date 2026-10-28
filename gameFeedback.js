function rejectSocket(socket, code, message, extra = {}) {
  if (!socket || typeof socket.emit !== 'function') return false;
  socket.emit('action_rejected', { code, message, ...extra });
  return true;
}

function rejectPlayer(io, room, playerToken, code, message, extra = {}) {
  if (!io || !room || !Array.isArray(room.players)) return false;
  const player = room.players.find(p => p.token === playerToken);
  if (!player || !player.id) return false;
  io.to(player.id).emit('action_rejected', { code, message, ...extra });
  return true;
}

module.exports = {
  rejectSocket,
  rejectPlayer
};
