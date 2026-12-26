const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 2 * 1024 * 1024,
});

app.use(express.static("public"));

const SUITS = ["spades", "hearts", "diamonds", "clubs"];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const rooms = {};
const roomTimers = {};

function normalizeSuit(suit) {
  if (typeof suit !== "string") return null;
  const s = suit.toLowerCase().trim();
  return SUITS.includes(s) ? s : null;
}

function sanitizeAvatar(avatar) {
  if (typeof avatar !== "string") return null;
  if (!avatar.startsWith("data:image/")) return null;
  if (avatar.length > 350000) return null;
  return avatar;
}

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ id: `${suit}-${rank}`, suit, rank });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function getTrickWinner(trick, trump) {
  if (!Array.isArray(trick) || trick.length === 0) return null;
  const trumpSuit = normalizeSuit(trump);
  const leadSuit = normalizeSuit(trick[0].card.suit);

  const trumps = trumpSuit
    ? trick.filter((p) => normalizeSuit(p.card.suit) === trumpSuit)
    : [];

  if (trumps.length > 0) {
    return trumps.reduce((best, cur) => (cur.card.rank > best.card.rank ? cur : best)).playerId;
  }

  const sameLead = trick.filter((p) => normalizeSuit(p.card.suit) === leadSuit);
  const pool = sameLead.length > 0 ? sameLead : trick;
  return pool.reduce((best, cur) => (cur.card.rank > best.card.rank ? cur : best)).playerId;
}

function getLegalCards(hand, trick, trump) {
  if (!Array.isArray(hand) || hand.length === 0) return [];
  if (!Array.isArray(trick) || trick.length === 0) return hand;

  const trumpSuit = normalizeSuit(trump);
  const leadSuit = normalizeSuit(trick[0].card.suit);
  const sameSuitCards = hand.filter((c) => normalizeSuit(c.suit) === leadSuit);

  if (sameSuitCards.length === 0) {
    return hand;
  }

  const trumpsOnTable = trumpSuit
    ? trick.filter((t) => normalizeSuit(t.card.suit) === trumpSuit)
    : [];

  if (trumpsOnTable.length === 0) {
    const leadOnTable = trick.filter((t) => normalizeSuit(t.card.suit) === leadSuit);
    const highestLeadRank = leadOnTable.reduce((m, t) => Math.max(m, t.card.rank), 0);
    const higherLeadCards = sameSuitCards.filter((c) => c.rank > highestLeadRank);
    if (higherLeadCards.length > 0) {
      return higherLeadCards;
    }
  }

  return sameSuitCards;
}

function clearRoomTimers(code) {
  if (roomTimers[code]) {
    clearTimeout(roomTimers[code]);
    delete roomTimers[code];
  }
}

function startRound(room) {
  clearRoomTimers(room.code);
  const deck = createDeck();
  room.phase = "BIDDING";
  room.dealerIndex = (room.dealerIndex + 1) % 4;
  room.turnIndex = (room.dealerIndex + 1) % 4;
  room.bids = [];
  room.highestBid = 0;
  room.declarerId = null;
  room.trump = null;
  room.trick = [];
  room.trickNumber = 1;
  room.lastSummary = null;
  room.roundNotes = null;
  room.trickWinnerBanner = null;

  room.players.forEach((p, idx) => {
    p.hand = deck.slice(idx * 13, (idx + 1) * 13).sort((a, b) =>
      a.suit === b.suit ? a.rank - b.rank : a.suit.localeCompare(b.suit)
    );
    p.wonTricks = 0;
  });
}

function emitRoomState(room) {
  const publicPlayers = room.players.map((p) => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar || null,
    isBot: !!p.isBot,
    connected: p.isBot ? true : !!p.connected,
    score: p.score,
    wonTricks: p.wonTricks,
    cardCount: p.hand.length,
  }));

  for (const p of room.players) {
    if (p.isBot || !p.socketId) continue;
    const isMyTurn =
      !room.trickWinnerBanner && room.players[room.turnIndex]?.id === p.id;
    const legalCardIds =
      room.phase === "TRICK_PLAY" && isMyTurn
        ? getLegalCards(p.hand, room.trick, room.trump).map((c) => c.id)
        : [];

    io.to(p.socketId).emit("state", {
      code: room.code,
      phase: room.phase,
      ownerId: room.ownerId,
      players: publicPlayers,
      myId: p.id,
      myHand: p.hand,
      legalCardIds,
      turnPlayerId: room.players[room.turnIndex]?.id || null,
      highestBid: room.highestBid,
      declarerId: room.declarerId,
      trump: room.trump,
      trick: room.trick,
      trickNumber: room.trickNumber,
      trickWinnerBanner: room.trickWinnerBanner,
      lastSummary: room.lastSummary,
      roundNotes: room.roundNotes,
      messages: room.messages || [],
    });
  }
}

function chooseBotBid(room, player) {
  const minBid = Math.max(5, room.highestBid + 1);
  if (minBid > 13) return null;

  const suitCounts = { spades: 0, hearts: 0, diamonds: 0, clubs: 0 };
  let strength = 0;
  for (const c of player.hand) {
    suitCounts[c.suit] += 1;
    if (c.rank === 14) strength += 1.0;
    else if (c.rank === 13) strength += 0.7;
    else if (c.rank === 12) strength += 0.4;
  }
  const maxSuit = Math.max(...Object.values(suitCounts));
  const estimate = Math.min(10, Math.round(strength + Math.max(0, maxSuit - 4) * 0.6));

  if (estimate >= minBid && estimate <= 8) return estimate;
  if (room.highestBid === 0 && room.bids.length === 3 && minBid === 5) return 5;
  return null;
}

function chooseBotTrump(player) {
  const counts = { spades: 0, hearts: 0, diamonds: 0, clubs: 0 };
  for (const c of player.hand) counts[c.suit] += 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

function chooseBotCard(room, player) {
  const legal = getLegalCards(player.hand, room.trick, room.trump);
  if (!legal.length) return null;

  if (room.trick.length === 0) {
    return legal[legal.length - 1];
  }

  const trumpSuit = normalizeSuit(room.trump);
  const leadSuit = normalizeSuit(room.trick[0].card.suit);
  const sortedAsc = [...legal].sort((a, b) => a.rank - b.rank);

  const currentBestId = getTrickWinner(room.trick, trumpSuit);
  const currentBestEntry = room.trick.find((t) => t.playerId === currentBestId);
  const currentBestScore = currentBestEntry
    ? (normalizeSuit(currentBestEntry.card.suit) === trumpSuit ? 100 : 0) +
      currentBestEntry.card.rank
    : 0;

  const winners = sortedAsc.filter((c) => {
    const cSuit = normalizeSuit(c.suit);
    const score =
      cSuit === trumpSuit ? 100 + c.rank : cSuit === leadSuit ? c.rank : -1;
    return score > currentBestScore;
  });

  return winners.length > 0 ? winners[0] : sortedAsc[0];
}

function applyBid(room, playerId, amount) {
  if (room.phase !== "BIDDING") return;
  const current = room.players[room.turnIndex];
  if (!current || current.id !== playerId) return;

  if (amount !== null) {
    if (typeof amount !== "number" || amount < 5 || amount > 13 || amount <= room.highestBid) return;
    room.highestBid = amount;
    room.declarerId = playerId;
  }
  room.bids.push({ playerId, amount });

  if (room.bids.length === 4) {
    if (!room.declarerId) {
      addSystemMessage(room, "Kimse ihale açmadı, kartlar yeniden dağıtıldı.");
      startRound(room);
    } else {
      room.phase = "TRUMP_SELECTION";
      room.turnIndex = room.players.findIndex((p) => p.id === room.declarerId);
      const decl = room.players[room.turnIndex];
      addSystemMessage(room, `${decl.name} ihaleyi ${room.highestBid} ile aldı.`);
    }
  } else {
    room.turnIndex = (room.turnIndex + 1) % 4;
  }
  emitRoomState(room);
  scheduleBotIfNeeded(room);
}

function applyTrump(room, playerId, suit) {
  const cleanSuit = normalizeSuit(suit);
  if (room.phase !== "TRUMP_SELECTION" || room.declarerId !== playerId) return;
  if (!cleanSuit) return;
  room.trump = cleanSuit;
  room.phase = "TRICK_PLAY";
  room.turnIndex = room.players.findIndex((p) => p.id === room.declarerId);
  const sym = { spades: "♠", hearts: "♥", diamonds: "♦", clubs: "♣" }[cleanSuit];
  addSystemMessage(room, `Koz seçildi: ${sym}`);
  emitRoomState(room);
  scheduleBotIfNeeded(room);
}

function applyPlayCard(room, playerId, cardId) {
  if (room.phase !== "TRICK_PLAY" || room.trickWinnerBanner) return;
  const player = room.players[room.turnIndex];
  if (!player || player.id !== playerId) return;

  const cardIndex = player.hand.findIndex((c) => c.id === cardId);
  if (cardIndex === -1) return;
  const card = player.hand[cardIndex];

  const legalCards = getLegalCards(player.hand, room.trick, room.trump);
  if (!legalCards.some((c) => c.id === card.id)) {
    return;
  }

  player.hand.splice(cardIndex, 1);
  room.trick.push({ playerId, card });

  if (room.trick.length < 4) {
    room.turnIndex = (room.turnIndex + 1) % 4;
    emitRoomState(room);
    scheduleBotIfNeeded(room);
    return;
  }

  const winnerId = getTrickWinner(room.trick, room.trump);
  const winner = room.players.find((p) => p.id === winnerId);
  winner.wonTricks += 1;
  room.trickWinnerBanner = {
    winnerId,
    winnerName: winner.name,
    until: Date.now() + 2500,
  };
  emitRoomState(room);

  clearRoomTimers(room.code);
  roomTimers[room.code] = setTimeout(() => {
    room.trick = [];
    room.trickWinnerBanner = null;

    if (room.trickNumber < 13) {
      room.trickNumber += 1;
      room.turnIndex = room.players.findIndex((p) => p.id === winnerId);
    } else {
      const deltas = {};
      const notes = {};
      for (const p of room.players) {
        if (p.id === room.declarerId) {
          const b = room.highestBid;
          if (p.wonTricks >= b + 3) {
            deltas[p.id] = -10 * b;
            notes[p.id] = `Yandan Battı (${p.wonTricks}/${b})`;
          } else if (p.wonTricks >= b) {
            deltas[p.id] = 10 * b + (p.wonTricks - b);
            notes[p.id] = `İhale Tamam (${p.wonTricks}/${b})`;
          } else {
            deltas[p.id] = -10 * b;
            notes[p.id] = `Battı (${p.wonTricks}/${b})`;
          }
        } else if (p.wonTricks === 0) {
          deltas[p.id] = -50;
          notes[p.id] = "0 El";
        } else {
          deltas[p.id] = p.wonTricks * 10;
          notes[p.id] = `${p.wonTricks} El`;
        }
        p.score += deltas[p.id];
      }
      room.lastSummary = deltas;
      room.roundNotes = notes;
      room.phase = "ROUND_END";

      const declarer = room.players.find((p) => p.id === room.declarerId);
      if (declarer && notes[declarer.id]?.startsWith("Yandan Battı")) {
        addSystemMessage(room, `⚠️ ${declarer.name} YANDAN BATTI! (${declarer.wonTricks} el / ${room.highestBid} ihale)`);
      }
    }
    emitRoomState(room);
    scheduleBotIfNeeded(room);
  }, 2500);
}

function scheduleBotIfNeeded(room) {
  clearRoomTimers(room.code);
  if (room.trickWinnerBanner) return;
  if (room.phase === "WAITING" || room.phase === "ROUND_END") return;

  const current = room.players[room.turnIndex];
  if (!current || !current.isBot) return;

  roomTimers[room.code] = setTimeout(() => {
    if (room.phase === "BIDDING") {
      applyBid(room, current.id, chooseBotBid(room, current));
    } else if (room.phase === "TRUMP_SELECTION") {
      applyTrump(room, current.id, chooseBotTrump(current));
    } else if (room.phase === "TRICK_PLAY") {
      const card = chooseBotCard(room, current);
      if (card) applyPlayCard(room, current.id, card.id);
    }
  }, 900);
}

function addSystemMessage(room, text) {
  const msg = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    playerId: "system",
    name: "Masa",
    avatar: null,
    text,
    time: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }),
  };
  room.messages.push(msg);
  if (room.messages.length > 200) room.messages.shift();
  io.to(room.code).emit("chatMessage", msg);
}

io.on("connection", (socket) => {
  socket.on("createRoom", ({ name, avatar, sessionToken }) => {
    const cleanName = (name || "").trim().slice(0, 12);
    if (!cleanName) {
      socket.emit("errorMsg", "Lütfen önce adınızı yazın.");
      return;
    }
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    const playerId = sessionToken || `p-${Math.random().toString(36).slice(2, 10)}`;

    rooms[code] = {
      code,
      ownerId: playerId,
      phase: "WAITING",
      dealerIndex: 3,
      turnIndex: 0,
      bids: [],
      highestBid: 0,
      declarerId: null,
      trump: null,
      trick: [],
      trickNumber: 0,
      trickWinnerBanner: null,
      lastSummary: null,
      roundNotes: null,
      messages: [],
      players: [
        {
          id: playerId,
          socketId: socket.id,
          connected: true,
          isBot: false,
          name: cleanName,
          avatar: sanitizeAvatar(avatar),
          score: 0,
          wonTricks: 0,
          hand: [],
        },
      ],
    };

    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    socket.join(code);
    socket.emit("session", { code, playerId });
    emitRoomState(rooms[code]);
  });

  socket.on("joinRoom", ({ code, name, avatar, sessionToken }) => {
    const cleanName = (name || "").trim().slice(0, 12);
    const room = rooms[(code || "").toUpperCase()];
    if (!room) {
      socket.emit("errorMsg", "Oda bulunamadı.");
      return;
    }

    if (sessionToken) {
      const existing = room.players.find((p) => p.id === sessionToken && !p.isBot);
      if (existing) {
        existing.socketId = socket.id;
        existing.connected = true;
        if (cleanName) existing.name = cleanName;
        if (sanitizeAvatar(avatar)) existing.avatar = sanitizeAvatar(avatar);
        socket.data.roomCode = room.code;
        socket.data.playerId = existing.id;
        socket.join(room.code);
        socket.emit("session", { code: room.code, playerId: existing.id });
        addSystemMessage(room, `${existing.name} masaya geri döndü.`);
        emitRoomState(room);
        scheduleBotIfNeeded(room);
        return;
      }
    }

    if (!cleanName) {
      socket.emit("errorMsg", "Lütfen önce adınızı yazın.");
      return;
    }
    if (room.players.length >= 4) {
      socket.emit("errorMsg", "Oda dolu.");
      return;
    }

    const playerId = `p-${Math.random().toString(36).slice(2, 10)}`;
    room.players.push({
      id: playerId,
      socketId: socket.id,
      connected: true,
      isBot: false,
      name: cleanName,
      avatar: sanitizeAvatar(avatar),
      score: 0,
      wonTricks: 0,
      hand: [],
    });

    socket.data.roomCode = room.code;
    socket.data.playerId = playerId;
    socket.join(room.code);
    socket.emit("session", { code: room.code, playerId });
    addSystemMessage(room, `${cleanName} masaya katıldı.`);

    if (room.players.length === 4) {
      startRound(room);
    }
    emitRoomState(room);
    scheduleBotIfNeeded(room);
  });

  socket.on("fillBotsByOwner", ({ code }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    if (socket.data.playerId !== room.ownerId) {
      socket.emit("errorMsg", "Bot ekleme yetkisi yalnızca masa sahibindedir.");
      return;
    }
    if (room.players.length >= 4) return;

    const botNames = ["Bot Poyraz", "Bot Defne", "Bot Kuzey"];
    let added = 0;
    while (room.players.length < 4) {
      const idx = room.players.length;
      room.players.push({
        id: `bot-${room.code}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        socketId: null,
        connected: true,
        isBot: true,
        name: botNames[added] || `Bot ${idx + 1}`,
        avatar: null,
        score: 0,
        wonTricks: 0,
        hand: [],
      });
      added += 1;
    }

    addSystemMessage(room, `Masa sahibi boş koltuklara ${added} bot ekledi.`);
    if (room.phase === "WAITING") {
      startRound(room);
    }
    emitRoomState(room);
    scheduleBotIfNeeded(room);
  });

  socket.on("chatMessage", ({ code, text }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.data.playerId);
    if (!player) return;

    const cleanText = (text || "").trim().slice(0, 180);
    if (!cleanText) return;

    const msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      playerId: player.id,
      name: player.name,
      avatar: player.avatar || null,
      text: cleanText,
      time: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }),
    };

    room.messages.push(msg);
    if (room.messages.length > 200) room.messages.shift();
    io.to(room.code).emit("chatMessage", msg);
  });

  socket.on("bid", ({ code, amount }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    applyBid(room, socket.data.playerId, amount);
  });

  socket.on("selectTrump", ({ code, suit }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    applyTrump(room, socket.data.playerId, suit);
  });

  socket.on("playCard", ({ code, cardId }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    applyPlayCard(room, socket.data.playerId, cardId);
  });

  socket.on("nextRound", ({ code }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room || room.phase !== "ROUND_END") return;
    startRound(room);
    emitRoomState(room);
    scheduleBotIfNeeded(room);
  });

  socket.on("leaveRoom", ({ code }) => {
    const roomCode = (code || socket.data.roomCode || "").toUpperCase();
    const room = rooms[roomCode];
    if (!room) return;

    const playerId = socket.data.playerId;
    const idx = room.players.findIndex((p) => p.id === playerId);
    if (idx === -1) return;

    const leavingPlayer = room.players[idx];
    room.players.splice(idx, 1);
    socket.leave(roomCode);
    socket.data.roomCode = null;

    if (leavingPlayer.socketId) {
      io.to(leavingPlayer.socketId).emit("leftRoom");
    }

    const humanPlayers = room.players.filter((p) => !p.isBot);
    if (humanPlayers.length === 0) {
      clearRoomTimers(roomCode);
      delete rooms[roomCode];
      return;
    }

    if (room.ownerId === playerId) {
      room.ownerId = humanPlayers[0].id;
    }

    if (room.players.length < 4) {
      clearRoomTimers(roomCode);
      room.phase = "WAITING";
      room.trick = [];
      room.trickWinnerBanner = null;
    }

    addSystemMessage(room, `${leavingPlayer.name} masadan ayrıldı.`);
    emitRoomState(room);
  });

  socket.on("disconnect", () => {
    const room = rooms[socket.data.roomCode];
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.data.playerId);
    if (!player || player.isBot) return;
    player.connected = false;
    player.socketId = null;
    addSystemMessage(room, `${player.name} bağlantısı koptu (geri dönebilir).`);
    emitRoomState(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => console.log(`Batak sunucusu çalışıyor: http://localhost:${PORT}`));