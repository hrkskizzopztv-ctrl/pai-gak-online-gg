const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 15000,
  pingTimeout: 25000
});

const PORT = process.env.PORT || 3000;

app.get('/health', (req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

app.get('/robots.txt', (req, res) => {
  const baseUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  res.type('text/plain').send(`User-agent: *\nAllow: /\nSitemap: ${baseUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (req, res) => {
  const baseUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  const today = new Date().toISOString().split('T')[0];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${baseUrl}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`);
});

app.use(express.static(path.join(__dirname, 'public')));

/* ============================================================
   Card & Rule Constants (Authoritative Server Logic)
   ============================================================ */
const SUITS = [
  { id: 'S', symbol: '♠', name: 'โพดำ', color: 'black' },
  { id: 'H', symbol: '♥', name: 'โพแดง', color: 'red' },
  { id: 'D', symbol: '♦', name: 'ข้าวหลามตัด', color: 'red' },
  { id: 'C', symbol: '♣', name: 'ดอกจิก', color: 'black' }
];
const RANK_LABELS = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10',
  11: 'J', 12: 'Q', 13: 'K', 14: 'A'
};
const DEFAULT_BOT_NAMES = ['บอทล่าง', 'สมชาย', 'สุดา', 'วิทยา'];
const BOT_AVATAR = '🤖';
const HUMAN_AVATARS = ['😎', '🦊', '🐯', '🐼'];

function createDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (let r = 2; r <= 14; r++) {
      deck.push({
        id: `${s.id}_${r}`,
        suit: s.id,
        symbol: s.symbol,
        color: s.color,
        rank: r,
        label: RANK_LABELS[r]
      });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function sortHand(hand) {
  const order = { S: 0, H: 1, C: 2, D: 3 };
  hand.sort((a, b) => {
    if (order[a.suit] !== order[b.suit]) return order[a.suit] - order[b.suit];
    return a.rank - b.rank;
  });
}

function sanitizeName(name, fallback) {
  const clean = String(name || '').trim().slice(0, 16);
  return clean || fallback;
}

function generateRoomCode() {
  let code;
  do {
    code = 'PG-' + Math.floor(1000 + Math.random() * 9000);
  } while (rooms.has(code));
  return code;
}

/* ============================================================
   Unified Card-Play & Kill Status Model
   ============================================================ */
function createPlayRecord(seatId, card, status, faceUp) {
  return {
    seatId,
    card: { ...card },
    status, // 'LEAD' | 'KILL' | 'KILLED' | 'FOLD' | 'SAFE' | 'FINAL_TOP' | 'FINAL_BOTTOM'
    faceUp: Boolean(faceUp),
    isWin: false,
    justRevealed: status === 'FINAL_BOTTOM'
  };
}

function markPreviousHighestKilled(room, prevSeat) {
  const prevPlay = room.game.trickPlays[prevSeat];
  if (!prevPlay || prevPlay.status === 'KILLED' || prevPlay.status === 'FOLD') return false;
  prevPlay.status = 'KILLED';
  prevPlay.faceUp = false;
  const victim = room.game.players[prevSeat];
  if (victim && !victim.eliminated) {
    victim.folds = Math.min(4, victim.folds + 1);
    if (victim.folds >= 4) {
      victim.eliminated = true;
      return true;
    }
  }
  return false;
}

/* ============================================================
   Rooms Store & Timers
   ============================================================ */
const rooms = new Map();

function createSeatConfig(seatId) {
  return {
    seatId,
    type: seatId === 0 ? 'empty' : 'bot', // 'human' | 'bot' | 'empty'
    socketId: null,
    name: DEFAULT_BOT_NAMES[seatId],
    avatar: seatId === 0 ? HUMAN_AVATARS[0] : BOT_AVATAR
  };
}

function createRoom(hostSocket, displayName) {
  const code = generateRoomCode();
  const name = sanitizeName(displayName, 'ผู้เล่น 1');
  const room = {
    code,
    hostSocketId: hostSocket.id,
    phase: 'LOBBY',
    seats: [0, 1, 2, 3].map(createSeatConfig),
    spectators: new Set(),
    voicePeers: new Map(), // socketId -> { muted: boolean }
    chatHistory: [],
    timers: new Set(),
    game: null,
    lastEvent: null,
    lastSeq: 0,
    lastWinnerSeat: null
  };
  room.seats[0] = {
    seatId: 0,
    type: 'human',
    socketId: hostSocket.id,
    name,
    avatar: HUMAN_AVATARS[0]
  };
  rooms.set(code, room);
  hostSocket.join(code);
  hostSocket.data.roomCode = code;
  return room;
}

function schedule(room, fn, ms) {
  const t = setTimeout(() => {
    room.timers.delete(t);
    if (rooms.has(room.code)) fn();
  }, ms);
  room.timers.add(t);
  return t;
}

function clearTimers(room) {
  for (const t of room.timers) clearTimeout(t);
  room.timers.clear();
}

function findHumanSeat(room, socketId) {
  return room.seats.find(s => s.type === 'human' && s.socketId === socketId) || null;
}

function pushEvent(room, payload) {
  room.lastSeq += 1;
  room.lastEvent = { seq: room.lastSeq, ...payload };
}

function activePlayers(room) {
  return room.game ? room.game.players.filter(p => !p.eliminated) : [];
}

function nextActiveSeat(room, fromSeat) {
  for (let i = 1; i <= 4; i++) {
    const s = (fromSeat + i) % 4;
    if (!room.game.players[s].eliminated) return s;
  }
  return fromSeat;
}

/* ============================================================
   State Serialization (Strict Card Privacy)
   ============================================================ */
function buildLobbyPayload(room, socketId) {
  const mySeatObj = findHumanSeat(room, socketId);
  return {
    code: room.code,
    phase: room.phase,
    isHost: room.hostSocketId === socketId,
    mySeat: mySeatObj ? mySeatObj.seatId : null,
    isSpectator: room.spectators.has(socketId) || !mySeatObj,
    spectatorCount: room.spectators.size,
    seats: room.seats.map(s => ({
      seatId: s.seatId,
      type: s.type,
      name: s.name,
      avatar: s.avatar,
      socketId: s.socketId || null,
      voiceActive: Boolean(s.socketId && room.voicePeers.has(s.socketId)),
      voiceMuted: s.socketId && room.voicePeers.has(s.socketId) ? Boolean(room.voicePeers.get(s.socketId).muted) : true,
      isHost: Boolean(s.socketId && s.socketId === room.hostSocketId),
      isMe: Boolean(s.socketId && s.socketId === socketId)
    }))
  };
}

function serializeCardPublic(play) {
  if (!play) return null;
  if (play.faceUp) return { ...play, card: { ...play.card } };
  // Hide face-down card values from other players
  return { ...play, card: null };
}

function buildGamePayload(room, socketId) {
  const g = room.game;
  const mySeatObj = findHumanSeat(room, socketId);
  const mySeat = mySeatObj ? mySeatObj.seatId : null;
  const isSpectator = room.spectators.has(socketId) || mySeat === null;
  const isGameOver = g.phase === 'GAME_OVER';

  // Spectators viewing all-bot games can peek at Seat 0's hand for entertainment
  const peekSeat = isSpectator && g.players[0] && !g.players[0].isHuman ? 0 : null;

  const trickPlays = {};
  for (let s = 0; s < 4; s++) {
    const pl = g.trickPlays[s];
    if (!pl) continue;
    if (isGameOver || pl.faceUp || s === mySeat) {
      trickPlays[s] = { ...pl, card: { ...pl.card } };
    } else {
      trickPlays[s] = serializeCardPublic(pl);
    }
  }

  const finalTopPlays = {};
  for (let s = 0; s < 4; s++) {
    const pl = g.finalTopPlays[s];
    if (pl) finalTopPlays[s] = { ...pl, card: { ...pl.card } };
  }

  const roundHistory = g.roundHistory.map(r => ({
    roundNum: r.roundNum,
    winnerSeat: r.winnerSeat,
    plays: r.plays.map(pl => {
      if (isGameOver || pl.faceUp || pl.seatId === mySeat) {
        return { ...pl, card: { ...pl.card } };
      }
      return { ...pl, card: null };
    })
  }));

  const players = g.players.map(p => {
    const showHand = p.id === mySeat || p.id === peekSeat || isGameOver;
    const vp = p.socketId ? room.voicePeers.get(p.socketId) : null;
    return {
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      isHuman: p.isHuman,
      socketId: p.socketId || null,
      voiceActive: Boolean(vp),
      voiceMuted: vp ? Boolean(vp.muted) : true,
      handCount: p.hand.length,
      hand: showHand ? p.hand.map(c => ({ ...c })) : [],
      folds: p.folds,
      tricksWon: p.tricksWon,
      eliminated: p.eliminated
    };
  });

  return {
    code: room.code,
    phase: g.phase,
    isHost: room.hostSocketId === socketId,
    mySeat,
    peekSeat,
    isSpectator,
    deckCount: g.deck.length,
    deckTopCard: (g.phase !== 'DEALING' && g.deck.length > 0) ? { ...g.deck[g.deck.length - 1] } : null,
    roundNum: g.roundNum,
    roundLeaderSeat: g.roundLeaderSeat,
    turnSeat: g.turnSeat,
    leadSuit: g.leadSuit,
    highestPlay: g.highestPlay ? { seatId: g.highestPlay.seatId, card: { ...g.highestPlay.card } } : null,
    finalTopWinnerSeat: g.finalTopWinnerSeat,
    players,
    trickPlays,
    finalTopPlays,
    roundHistory,
    rankings: isGameOver ? g.rankings : [],
    event: room.lastEvent
  };
}

function broadcastRoom(room) {
  const socketIds = io.sockets.adapter.rooms.get(room.code);
  if (!socketIds) return;
  for (const sid of socketIds) {
    const sock = io.sockets.sockets.get(sid);
    if (!sock) continue;
    if (room.phase === 'LOBBY' || !room.game) {
      sock.emit('lobbyState', buildLobbyPayload(room, sid));
    } else {
      sock.emit('gameState', buildGamePayload(room, sid));
    }
  }
}

/* ============================================================
   Game Flow (Server-Authoritative)
   ============================================================ */
function startGame(room) {
  const activeSeatConfigs = room.seats.filter(s => s.type !== 'empty');
  if (activeSeatConfigs.length < 2) return false;

  clearTimers(room);
  const deck = createDeck();
  const players = room.seats.map(s => ({
    id: s.seatId,
    name: s.type === 'empty' ? 'ว่าง' : s.name,
    avatar: s.type === 'empty' ? '🪑' : s.avatar,
    isHuman: s.type === 'human',
    socketId: s.type === 'human' ? s.socketId : null,
    hand: [],
    folds: 0,
    tricksWon: 0,
    eliminated: s.type === 'empty'
  }));

  const prevWin = room.lastWinnerSeat;
  const firstActive = (prevWin !== null && players[prevWin] && !players[prevWin].eliminated)
    ? prevWin
    : players.find(p => !p.eliminated).id;
  room.phase = 'PLAYING';
  room.game = {
    phase: 'DEALING',
    deck,
    players,
    roundNum: 1,
    roundLeaderSeat: firstActive,
    turnSeat: firstActive,
    leadSuit: null,
    trickPlays: {},
    highestPlay: null,
    playsInCurrentTrick: 0,
    expectedPlaysInTrick: activeSeatConfigs.length,
    finalTopWinnerSeat: null,
    finalTopPlays: {},
    finalBottomPlays: {},
    roundHistory: [],
    centerTopCard: null,
    centerWinner: null,
    rankings: []
  };

  pushEvent(room, { type: 'shuffle' });
  broadcastRoom(room);

  // Deal 6 cards per active seat with realistic timing
  const activeIds = players.filter(p => !p.eliminated).map(p => p.id);
  const queue = [];
  for (let r = 0; r < 6; r++) {
    for (const sid of activeIds) queue.push(sid);
  }
  let step = 0;

  function dealOne() {
    if (!room.game || room.game.phase !== 'DEALING') return;
    if (step >= queue.length) {
      schedule(room, () => {
        if (!room.game) return;
        room.game.players.forEach(p => {
          sortHand(p.hand);
          p.initialHand = p.hand.map(c => ({ ...c }));
        });
        room.game.centerTopCard = room.game.deck.length > 0 ? { ...room.game.deck[room.game.deck.length - 1] } : null;
        room.game.centerWinner = null;
        if (room.game.centerTopCard) {
          const targetSuit = room.game.centerTopCard.suit;
          let best = null;
          for (const p of room.game.players) {
            if (p.eliminated) continue;
            for (const c of (p.initialHand || [])) {
              if (c.suit === targetSuit && (!best || c.rank > best.card.rank)) {
                best = { seatId: p.id, card: { ...c } };
              }
            }
          }
          room.game.centerWinner = best;
        }
        room.game.phase = 'PLAYING_LEAD';
        room.game.turnSeat = room.game.roundLeaderSeat;
        pushEvent(room, { type: 'dealComplete' });
        broadcastRoom(room);
        maybeScheduleBot(room);
      }, 320);
      return;
    }
    const seat = queue[step++];
    const card = room.game.deck.pop();
    room.game.players[seat].hand.push(card);
    sortHand(room.game.players[seat].hand);
    pushEvent(room, { type: 'dealCard', seat });
    broadcastRoom(room);
    schedule(room, dealOne, 145);
  }

  schedule(room, dealOne, 1150);
  return true;
}

function executePlayCard(room, seatId, cardId, forceFold = false) {
  const g = room.game;
  if (!g) return;
  const player = g.players[seatId];
  if (!player || player.eliminated) return;
  const idx = player.hand.findIndex(c => c.id === cardId);
  if (idx === -1) return;
  const card = player.hand[idx];

  // Enforce strict same-suit fight rule before removing card
  if (g.phase === 'PLAYING_FOLLOW' && !forceFold && player.isHuman && g.leadSuit && g.highestPlay) {
    const canBeat = card.suit === g.leadSuit && card.rank > g.highestPlay.card.rank;
    if (!canBeat) return;
  }

  // Leader cannot fold during PLAYING_LEAD
  if (g.phase === 'PLAYING_LEAD' && forceFold) return;

  player.hand.splice(idx, 1);

  if (g.phase === 'PLAYING_LEAD') {
    g.expectedPlaysInTrick = activePlayers(room).length;
    g.leadSuit = card.suit;
    g.trickPlays[seatId] = createPlayRecord(seatId, card, 'LEAD', true);
    g.highestPlay = { seatId, card };
    g.playsInCurrentTrick = 1;
    pushEvent(room, { type: 'play', seat: seatId, isKill: false, isFold: false });

    if (activePlayers(room).length <= 1) {
      broadcastRoom(room);
      schedule(room, () => resolveTrick(room), 650);
      return;
    }
    g.phase = 'PLAYING_FOLLOW';
    g.turnSeat = nextActiveSeat(room, seatId);
    broadcastRoom(room);
    maybeScheduleBot(room);
    return;
  }

  if (g.phase === 'PLAYING_FOLLOW') {
    const noLeadYet = !g.leadSuit || !g.highestPlay;
    const isSameSuit = !noLeadYet && card.suit === g.leadSuit;
    const canBeat = noLeadYet || (isSameSuit && card.rank > g.highestPlay.card.rank);
    let elimByKill = false;
    let elimByFold = false;
    let didKill = false;
    let didFold = false;

    if (noLeadYet || (canBeat && !forceFold)) {
      if (!noLeadYet && g.highestPlay) {
        const prevSeat = g.highestPlay.seatId;
        elimByKill = markPreviousHighestKilled(room, prevSeat);
        didKill = true;
      }
      g.leadSuit = card.suit;
      g.trickPlays[seatId] = createPlayRecord(seatId, card, noLeadYet ? 'LEAD' : 'KILL', true);
      g.highestPlay = { seatId, card };
    } else {
      didFold = true;
      g.trickPlays[seatId] = createPlayRecord(seatId, card, 'FOLD', false);
      player.folds = Math.min(4, player.folds + 1);
      if (player.folds >= 4) {
        player.eliminated = true;
        elimByFold = true;
      }
    }

    pushEvent(room, {
      type: 'play',
      seat: seatId,
      isKill: didKill,
      isFold: didFold,
      elim: elimByKill || elimByFold
    });
    g.playsInCurrentTrick += 1;

    if (activePlayers(room).length <= 1) {
      broadcastRoom(room);
      schedule(room, () => resolveTrick(room), 950);
      return;
    }

    if (g.playsInCurrentTrick >= g.expectedPlaysInTrick) {
      g.turnSeat = -1;
      broadcastRoom(room);
      schedule(room, () => resolveTrick(room), 950);
    } else {
      g.turnSeat = nextActiveSeat(room, seatId);
      broadcastRoom(room);
      maybeScheduleBot(room);
    }
    return;
  }

  if (g.phase === 'FINAL_TOP_SELECT') {
    const play = createPlayRecord(seatId, card, 'FINAL_TOP', true);
    g.trickPlays[seatId] = play;
    g.finalTopPlays[seatId] = play;
    g.playsInCurrentTrick += 1;
    pushEvent(room, { type: 'play', seat: seatId, isKill: false, isFold: false });

    if (g.playsInCurrentTrick >= g.expectedPlaysInTrick) {
      g.turnSeat = -1;
      broadcastRoom(room);
      schedule(room, () => resolveFinalTop(room), 850);
    } else {
      g.turnSeat = nextActiveSeat(room, seatId);
      broadcastRoom(room);
      maybeScheduleBot(room);
    }
    return;
  }

  if (g.phase === 'FINAL_BOTTOM_REVEAL') {
    const play = createPlayRecord(seatId, card, 'FINAL_BOTTOM', true);
    play.justRevealed = true;
    g.trickPlays[seatId] = play;
    g.finalBottomPlays[seatId] = play;
    g.playsInCurrentTrick += 1;
    pushEvent(room, { type: 'reveal', seat: seatId });

    if (g.playsInCurrentTrick >= g.expectedPlaysInTrick) {
      g.turnSeat = -1;
      broadcastRoom(room);
      schedule(room, () => resolveFinalBottom(room), 1850);
    } else {
      g.turnSeat = nextActiveSeat(room, seatId);
      broadcastRoom(room);
      maybeScheduleBot(room);
    }
  }
}

function resolveTrick(room) {
  const g = room.game;
  if (!g) return;
  const survivors = activePlayers(room);
  if (survivors.length === 1) {
    finishGame(room, survivors[0].id, 'ผู้เล่นคนอื่นหมอบครบ 4 ใบหมดแล้ว!');
    return;
  }

  const winnerSeat = g.highestPlay ? g.highestPlay.seatId : nextActiveSeat(room, g.roundLeaderSeat);
  const winner = g.players[winnerSeat];
  g.roundLeaderSeat = winnerSeat;
  if (g.trickPlays[winnerSeat]) g.trickPlays[winnerSeat].isWin = true;
  if (winner) winner.tricksWon += 1;

  const playsSnapshot = Object.values(g.trickPlays).map(pl => ({ ...pl, card: { ...pl.card } }));
  g.roundHistory.push({
    roundNum: g.roundNum,
    winnerSeat,
    plays: playsSnapshot
  });

  g.phase = 'TRICK_RESOLVE';
  pushEvent(room, { type: 'trickWin', seat: winnerSeat, roundNum: g.roundNum });
  broadcastRoom(room);

  schedule(room, () => {
    if (!room.game) return;
    g.trickPlays = {};
    g.leadSuit = null;
    g.highestPlay = null;
    g.playsInCurrentTrick = 0;

    if (g.roundNum >= 4) {
      g.phase = 'FINAL_TOP_SELECT';
      g.expectedPlaysInTrick = activePlayers(room).length;
      g.turnSeat = g.roundLeaderSeat;
      if (g.players[g.turnSeat].eliminated) {
        g.turnSeat = nextActiveSeat(room, g.turnSeat);
      }
      pushEvent(room, { type: 'finalPhase' });
      broadcastRoom(room);
      maybeScheduleBot(room);
    } else {
      g.roundNum += 1;
      g.phase = 'PLAYING_LEAD';
      g.turnSeat = g.roundLeaderSeat;
      if (g.players[g.turnSeat].eliminated) {
        g.turnSeat = nextActiveSeat(room, g.turnSeat);
      }
      broadcastRoom(room);
      maybeScheduleBot(room);
    }
  }, 1550);
}

function resolveFinalTop(room) {
  const g = room.game;
  if (!g) return;
  const active = activePlayers(room);
  const leadPlay = g.finalTopPlays[g.roundLeaderSeat] || g.finalTopPlays[active[0].id];
  const leadSuit = leadPlay.card.suit;

  let topPlay = leadPlay;
  for (const p of active) {
    const pl = g.finalTopPlays[p.id];
    if (pl && pl.card.suit === leadSuit && pl.card.rank > topPlay.card.rank) {
      topPlay = pl;
    }
  }
  topPlay.isWin = true;
  g.finalTopWinnerSeat = topPlay.seatId;
  g.phase = 'FINAL_TOP_REVEAL';
  pushEvent(room, { type: 'finalTopWin', seat: topPlay.seatId });
  broadcastRoom(room);

  schedule(room, () => {
    if (!room.game) return;
    g.phase = 'FINAL_BOTTOM_REVEAL';
    g.trickPlays = {};
    g.playsInCurrentTrick = 0;
    g.expectedPlaysInTrick = activePlayers(room).length;
    g.turnSeat = g.finalTopWinnerSeat;
    if (g.players[g.turnSeat].eliminated) {
      g.turnSeat = nextActiveSeat(room, g.turnSeat);
    }
    pushEvent(room, { type: 'finalBottomStart' });
    broadcastRoom(room);
    maybeScheduleBot(room);
  }, 1600);
}

function resolveFinalBottom(room) {
  const g = room.game;
  if (!g) return;
  const active = activePlayers(room);
  const leadPlay = g.finalBottomPlays[g.finalTopWinnerSeat] || g.finalBottomPlays[active[0].id];
  const leadSuit = leadPlay.card.suit;

  let winnerPlay = leadPlay;
  for (const p of active) {
    const pl = g.finalBottomPlays[p.id];
    if (pl && pl.card.suit === leadSuit && pl.card.rank > winnerPlay.card.rank) {
      winnerPlay = pl;
    }
  }
  winnerPlay.isWin = true;
  g.players[winnerPlay.seatId].tricksWon += 1;

  finishGame(
    room,
    winnerPlay.seatId,
    `ใบสุดท้ายดอก ${SUITS.find(s => s.id === winnerPlay.card.suit).symbol} แต้ม ${winnerPlay.card.label} ใหญ่ที่สุด!`
  );
}

function finishGame(room, winnerSeat, reason) {
  const g = room.game;
  if (!g) return;
  clearTimers(room);
  room.lastWinnerSeat = winnerSeat;
  g.phase = 'GAME_OVER';
  g.turnSeat = -1;

  const rankings = [...g.players].sort((a, b) => {
    if (a.id === winnerSeat) return -1;
    if (b.id === winnerSeat) return 1;
    if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
    const ca = g.finalBottomPlays[a.id]?.card?.rank || 0;
    const cb = g.finalBottomPlays[b.id]?.card?.rank || 0;
    if (cb !== ca) return cb - ca;
    return a.folds - b.folds;
  }).map((p, idx) => ({
    rank: idx + 1,
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    eliminated: p.eliminated,
    folds: p.folds,
    tricksWon: p.tricksWon,
    isWinner: p.id === winnerSeat,
    beatCenter: Boolean(g.centerWinner && g.centerWinner.seatId === p.id),
    beatCenterCard: (g.centerWinner && g.centerWinner.seatId === p.id) ? { ...g.centerWinner.card } : null,
    finalCard: g.finalBottomPlays[p.id]?.card || null
  }));

  g.rankings = rankings;
  pushEvent(room, { type: 'gameOver', winnerSeat, reason });
  broadcastRoom(room);
}

/* ============================================================
   Bot AI
   ============================================================ */
function maybeScheduleBot(room) {
  const g = room.game;
  if (!g) return;
  const seat = g.turnSeat;
  const p = g.players[seat];
  if (!p || p.isHuman || p.eliminated) return;
  if (!['PLAYING_LEAD', 'PLAYING_FOLLOW', 'FINAL_TOP_SELECT', 'FINAL_BOTTOM_REVEAL'].includes(g.phase)) {
    return;
  }
  const delay = g.phase === 'FINAL_BOTTOM_REVEAL' ? 1400 : 850 + Math.random() * 450;
  schedule(room, () => {
    if (!room.game || room.game.turnSeat !== seat) return;
    const chosen = chooseBotCard(room.game, p);
    if (chosen) executePlayCard(room, seat, chosen.id);
  }, delay);
}

function chooseBotCard(g, bot) {
  const hand = [...bot.hand];
  if (hand.length === 0) return null;

  if (g.phase === 'PLAYING_LEAD') {
    const suitCounts = {};
    hand.forEach(c => { suitCounts[c.suit] = (suitCounts[c.suit] || 0) + 1; });
    hand.sort((a, b) => {
      const aHigh = a.rank >= 12 ? 1 : 0;
      const bHigh = b.rank >= 12 ? 1 : 0;
      if (aHigh !== bHigh) return aHigh - bHigh;
      if (suitCounts[b.suit] !== suitCounts[a.suit]) return suitCounts[b.suit] - suitCounts[a.suit];
      return a.rank - b.rank;
    });
    return hand[0];
  }

  if (g.phase === 'PLAYING_FOLLOW') {
    if (!g.leadSuit || !g.highestPlay) {
      hand.sort((a, b) => a.rank - b.rank);
      return hand[0];
    }
    const killers = hand
      .filter(c => c.suit === g.leadSuit && c.rank > g.highestPlay.card.rank)
      .sort((a, b) => a.rank - b.rank);
    if (killers.length > 0) return killers[0];

    const suitCounts = {};
    hand.forEach(c => { suitCounts[c.suit] = (suitCounts[c.suit] || 0) + 1; });
    hand.sort((a, b) => a.rank - b.rank || suitCounts[a.suit] - suitCounts[b.suit]);
    return hand[0];
  }

  if (g.phase === 'FINAL_TOP_SELECT') {
    const sorted = [...hand].sort((a, b) => a.rank - b.rank);
    return sorted[0];
  }

  return hand[0];
}

/* ============================================================
   Socket.IO Events
   ============================================================ */
function leaveCurrentRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.leave(code);
  socket.data.roomCode = null;
  if (!room) return;

  room.spectators.delete(socket.id);
  if (room.voicePeers.has(socket.id)) {
    room.voicePeers.delete(socket.id);
    io.to(room.code).emit('voicePeerLeft', { socketId: socket.id });
  }
  const seatObj = findHumanSeat(room, socket.id);

  if (seatObj) {
    if (room.phase === 'LOBBY') {
      seatObj.type = seatObj.seatId === 0 ? 'empty' : 'bot';
      seatObj.socketId = null;
      seatObj.name = DEFAULT_BOT_NAMES[seatObj.seatId];
      seatObj.avatar = BOT_AVATAR;
    } else if (room.game) {
      // Seamlessly turn disconnected player into bot mid-game
      seatObj.type = 'bot';
      seatObj.socketId = null;
      const p = room.game.players[seatObj.seatId];
      if (p) {
        p.isHuman = false;
        p.socketId = null;
        if (!p.name.endsWith('(บอท)')) p.name = `${p.name} (บอท)`.slice(0, 18);
        p.avatar = BOT_AVATAR;
      }
      if (room.game.turnSeat === seatObj.seatId) {
        maybeScheduleBot(room);
      }
    }
  }

  // Reassign host if needed
  if (room.hostSocketId === socket.id) {
    const nextHuman = room.seats.find(s => s.type === 'human' && s.socketId);
    if (nextHuman) {
      room.hostSocketId = nextHuman.socketId;
    } else if (room.spectators.size > 0) {
      room.hostSocketId = Array.from(room.spectators)[0];
    } else {
      room.hostSocketId = null;
    }
  }

  const remainingHumans = room.seats.some(s => s.type === 'human') || room.spectators.size > 0;
  if (!remainingHumans) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }

  broadcastRoom(room);
}

io.on('connection', socket => {
  socket.on('createRoom', ({ name } = {}, cb) => {
    leaveCurrentRoom(socket);
    const room = createRoom(socket, name);
    if (typeof cb === 'function') cb({ ok: true, code: room.code });
    broadcastRoom(room);
  });

  socket.on('joinRoom', ({ code, name } = {}, cb) => {
    const normalized = String(code || '').trim().toUpperCase();
    const room = rooms.get(normalized);
    if (!room) {
      if (typeof cb === 'function') cb({ ok: false, error: 'ไม่พบห้องนี้ กรุณาตรวจสอบรหัสห้องอีกครั้ง' });
      return;
    }
    leaveCurrentRoom(socket);
    socket.join(room.code);
    socket.data.roomCode = room.code;

    const cleanName = sanitizeName(name, 'ผู้เล่น');
    if (room.phase === 'LOBBY') {
      // Take an empty seat first, otherwise replace a bot seat
      let target = room.seats.find(s => s.type === 'empty');
      if (!target) target = room.seats.find(s => s.type === 'bot');
      if (target) {
        target.type = 'human';
        target.socketId = socket.id;
        target.name = cleanName;
        target.avatar = HUMAN_AVATARS[target.seatId % HUMAN_AVATARS.length];
      } else {
        room.spectators.add(socket.id);
      }
    } else {
      room.spectators.add(socket.id);
    }

    if (!room.hostSocketId) room.hostSocketId = socket.id;
    if (typeof cb === 'function') cb({ ok: true, code: room.code });
    broadcastRoom(room);
  });

  socket.on('updateName', ({ name } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const seatObj = findHumanSeat(room, socket.id);
    if (!seatObj) return;
    seatObj.name = sanitizeName(name, 'ผู้เล่น');
    broadcastRoom(room);
  });

  socket.on('toggleSeat', ({ seatId } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'LOBBY' || room.hostSocketId !== socket.id) return;
    const seat = room.seats[Number(seatId)];
    if (!seat) return;

    if (seat.type === 'human' && seat.socketId === socket.id) {
      // Host steps down to spectator and puts a bot in their seat
      room.spectators.add(socket.id);
      seat.type = 'bot';
      seat.socketId = null;
      seat.name = DEFAULT_BOT_NAMES[seat.seatId];
      seat.avatar = BOT_AVATAR;
    } else if (seat.type === 'bot') {
      seat.type = 'empty';
      seat.socketId = null;
      seat.name = 'ว่าง';
      seat.avatar = '🪑';
    } else if (seat.type === 'empty') {
      if (room.spectators.has(socket.id)) {
        // Host reclaims seat
        room.spectators.delete(socket.id);
        seat.type = 'human';
        seat.socketId = socket.id;
        seat.name = sanitizeName(seat.name === 'ว่าง' ? 'คุณ' : seat.name, 'คุณ');
        seat.avatar = HUMAN_AVATARS[seat.seatId % HUMAN_AVATARS.length];
      } else {
        seat.type = 'bot';
        seat.socketId = null;
        seat.name = DEFAULT_BOT_NAMES[seat.seatId];
        seat.avatar = BOT_AVATAR;
      }
    }
    broadcastRoom(room);
  });

  socket.on('toggleSelfSpectate', ({ name } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'LOBBY') return;
    const mySeat = findHumanSeat(room, socket.id);
    if (mySeat) {
      // Step into spectator mode and fill seat with bot
      room.spectators.add(socket.id);
      mySeat.type = 'bot';
      mySeat.socketId = null;
      mySeat.name = DEFAULT_BOT_NAMES[mySeat.seatId];
      mySeat.avatar = BOT_AVATAR;
    } else {
      // Try to reclaim an empty or bot seat
      let target = room.seats.find(s => s.type === 'empty') || room.seats.find(s => s.type === 'bot');
      if (!target) return;
      room.spectators.delete(socket.id);
      target.type = 'human';
      target.socketId = socket.id;
      target.name = sanitizeName(name, 'คุณ');
      target.avatar = HUMAN_AVATARS[target.seatId % HUMAN_AVATARS.length];
    }
    broadcastRoom(room);
  });

  socket.on('startGame', (_, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    const activeCount = room.seats.filter(s => s.type !== 'empty').length;
    if (activeCount < 2) {
      if (typeof cb === 'function') cb({ ok: false, error: 'ต้องมีผู้เล่นหรือบอทอย่างน้อย 2 ที่นั่ง' });
      return;
    }
    startGame(room);
    if (typeof cb === 'function') cb({ ok: true });
  });

  socket.on('playCard', ({ cardId, forceFold } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.game) return;
    const seatObj = findHumanSeat(room, socket.id);
    if (!seatObj) return;
    if (room.game.turnSeat !== seatObj.seatId) return;
    executePlayCard(room, seatObj.seatId, cardId, Boolean(forceFold));
  });

  socket.on('playAgain', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    startGame(room);
  });

  socket.on('backToLobby', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    clearTimers(room);
    room.lastWinnerSeat = null;
    room.phase = 'LOBBY';
    room.game = null;
    broadcastRoom(room);
  });

  socket.on('leaveRoom', () => {
    leaveCurrentRoom(socket);
  });

  /* ---- Text Chat (in-memory per room, zero personal data stored) ---- */
  socket.on('chatMessage', ({ text } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!clean) return;
    const seatObj = findHumanSeat(room, socket.id);
    const msg = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      seatId: seatObj ? seatObj.seatId : null,
      socketId: socket.id,
      name: seatObj ? seatObj.name : 'คนดู',
      avatar: seatObj ? seatObj.avatar : '👀',
      text: clean,
      ts: Date.now()
    };
    room.chatHistory.push(msg);
    if (room.chatHistory.length > 50) room.chatHistory.shift();
    io.to(room.code).emit('chatMessage', msg);
  });

  /* ---- WebRTC Voice Chat Signaling ---- */
  socket.on('voiceJoin', ({ muted = false } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const existingPeers = Array.from(room.voicePeers.entries())
      .filter(([sid]) => sid !== socket.id)
      .map(([sid, info]) => ({ socketId: sid, muted: Boolean(info.muted) }));
    room.voicePeers.set(socket.id, { muted: Boolean(muted) });
    socket.emit('voicePeers', { peers: existingPeers });
    socket.to(room.code).emit('voicePeerJoined', { socketId: socket.id, muted: Boolean(muted) });
    broadcastRoom(room);
  });

  socket.on('voiceLeave', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (room.voicePeers.delete(socket.id)) {
      socket.to(room.code).emit('voicePeerLeft', { socketId: socket.id });
      broadcastRoom(room);
    }
  });

  socket.on('voiceMuteState', ({ muted } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const info = room.voicePeers.get(socket.id);
    if (!info) return;
    info.muted = Boolean(muted);
    socket.to(room.code).emit('voicePeerMute', { socketId: socket.id, muted: info.muted });
    broadcastRoom(room);
  });

  socket.on('voiceOffer', ({ to, sdp } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !to || !sdp) return;
    io.to(to).emit('voiceOffer', { from: socket.id, sdp });
  });

  socket.on('voiceAnswer', ({ to, sdp } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !to || !sdp) return;
    io.to(to).emit('voiceAnswer', { from: socket.id, sdp });
  });

  socket.on('voiceIce', ({ to, candidate } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !to || !candidate) return;
    io.to(to).emit('voiceIce', { from: socket.id, candidate });
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

function getLocalLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================');
  console.log('  ไพ่กั๊กออนไลน์ พร้อมใช้งานแล้ว!');
  console.log(`  คอมพิวเตอร์: http://localhost:${PORT}`);
  const ips = getLocalLanIps();
  ips.forEach(ip => console.log(`  มือถือ (Wi-Fi เดียวกัน): http://${ip}:${PORT}`));
  console.log('========================================\n');
});
