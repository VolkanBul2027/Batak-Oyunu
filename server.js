const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 2 * 1024 * 1024, // Profil fotoğrafı için 2MB sınır
});

app.use(express.static("public"));

const SUITS = ["spades", "hearts", "diamonds", "clubs"];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const rooms = {};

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
  const leadSuit = trick[0].card.suit;
  const trumps = trick.filter((p) => p.card.suit === trump);
  const pool = trumps.length > 0 ? trumps : trick.filter((p) => p.card.suit === leadSuit);
  return pool.reduce((best, cur) => (cur.card.rank > best.card.rank ? cur : best)).playerId;
}

function startRound(room) {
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
    score: p.score,
    wonTricks: p.wonTricks,
    cardCount: p.hand.length,
  }));

  for (const p of room.players) {
    io.to(p.id).emit("state", {
      code: room.code,
      phase: room.phase,
      players: publicPlayers,
      myId: p.id,
      myHand: p.hand,
      turnPlayerId: room.players[room.turnIndex]?.id || null,
      highestBid: room.highestBid,
      declarerId: room.declarerId,
      trump: room.trump,
      trick: room.trick,
      trickNumber: room.trickNumber,
      lastSummary: room.lastSummary,
      messages: room.messages || [],
    });
  }
}

io.on("connection", (socket) => {
  socket.on("createRoom", ({ name, avatar }) => {
    const cleanName = (name || "").trim().slice(0, 12);
    if (!cleanName) {
      socket.emit("errorMsg", "Lütfen önce adınızı yazın.");
      return;
    }
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    rooms[code] = {
      code,
      phase: "WAITING",
      dealerIndex: 3,
      turnIndex: 0,
      bids: [],
      highestBid: 0,
      declarerId: null,
      trump: null,
      trick: [],
      trickNumber: 0,
      lastSummary: null,
      messages: [],
      players: [
        {
          id: socket.id,
          name: cleanName,
          avatar: sanitizeAvatar(avatar),
          score: 0,
          wonTricks: 0,
          hand: [],
        },
      ],
    };
    socket.join(code);
    emitRoomState(rooms[code]);
  });

  socket.on("joinRoom", ({ code, name, avatar }) => {
    const cleanName = (name || "").trim().slice(0, 12);
    if (!cleanName) {
      socket.emit("errorMsg", "Lütfen önce adınızı yazın.");
      return;
    }
    const room = rooms[(code || "").toUpperCase()];
    if (!room || room.players.length >= 4) {
      socket.emit("errorMsg", "Oda bulunamadı veya dolu.");
      return;
    }
    room.players.push({
      id: socket.id,
      name: cleanName,
      avatar: sanitizeAvatar(avatar),
      score: 0,
      wonTricks: 0,
      hand: [],
    });
    socket.join(room.code);
    if (room.players.length === 4) {
      startRound(room);
    }
    emitRoomState(room);
  });

  socket.on("chatMessage", ({ code, text }) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.id);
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
    const room = rooms[code];
    if (!room || room.phase !== "BIDDING") return;
    if (room.players[room.turnIndex].id !== socket.id) return;

    if (amount !== null) {
      if (amount < 5 || amount > 13 || amount <= room.highestBid) return;
      room.highestBid = amount;
      room.declarerId = socket.id;
    }
    room.bids.push({ playerId: socket.id, amount });

    if (room.bids.length === 4) {
      if (!room.declarerId) {
        startRound(room);
      } else {
        room.phase = "TRUMP_SELECTION";
        room.turnIndex = room.players.findIndex((p) => p.id === room.declarerId);
      }
    } else {
      room.turnIndex = (room.turnIndex + 1) % 4;
    }
    emitRoomState(room);
  });

  socket.on("selectTrump", ({ code, suit }) => {
    const room = rooms[code];
    if (!room || room.phase !== "TRUMP_SELECTION" || room.declarerId !== socket.id) return;
    room.trump = suit;
    room.phase = "TRICK_PLAY";
    room.turnIndex = room.players.findIndex((p) => p.id === room.declarerId);
    emitRoomState(room);
  });

  socket.on("playCard", ({ code, cardId }) => {
    const room = rooms[code];
    if (!room || room.phase !== "TRICK_PLAY") return;
    const player = room.players[room.turnIndex];
    if (!player || player.id !== socket.id) return;

    const cardIndex = player.hand.findIndex((c) => c.id === cardId);
    if (cardIndex === -1) return;
    const card = player.hand[cardIndex];

    if (room.trick.length > 0) {
      const leadSuit = room.trick[0].card.suit;
      const hasLead = player.hand.some((c) => c.suit === leadSuit);
      if (hasLead && card.suit !== leadSuit) return;
    }

    player.hand.splice(cardIndex, 1);
    room.trick.push({ playerId: socket.id, card });

    if (room.trick.length < 4) {
      room.turnIndex = (room.turnIndex + 1) % 4;
    } else {
      const winnerId = getTrickWinner(room.trick, room.trump);
      const winner = room.players.find((p) => p.id === winnerId);
      winner.wonTricks += 1;
      room.trick = [];

      if (room.trickNumber < 13) {
        room.trickNumber += 1;
        room.turnIndex = room.players.findIndex((p) => p.id === winnerId);
      } else {
        const deltas = {};
        for (const p of room.players) {
          if (p.id === room.declarerId) {
            const b = room.highestBid;
            deltas[p.id] = p.wonTricks >= b ? 10 * b + (p.wonTricks - b) : -10 * b;
          } else if (p.wonTricks === 0) {
            deltas[p.id] = -50;
          } else {
            deltas[p.id] = p.wonTricks * 10;
          }
          p.score += deltas[p.id];
        }
        room.lastSummary = deltas;
        room.phase = "ROUND_END";
      }
    }
    emitRoomState(room);
  });

  socket.on("nextRound", ({ code }) => {
    const room = rooms[code];
    if (!room || room.phase !== "ROUND_END") return;
    startRound(room);
    emitRoomState(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => console.log(`Batak sunucusu çalışıyor: http://localhost:${PORT}`));