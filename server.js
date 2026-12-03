require("dotenv").config();

const path = require("path");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("./db");
const { authenticateToken } = require("./auth");

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function createToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: "24h" });
}

async function findUserById(userId) {
  const result = await db.query(
    "SELECT id, name, email, balance, created_at FROM users WHERE id = $1",
    [userId]
  );
  return result.rows[0] || null;
}

app.post("/api/register", async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  if (name.length < 2) {
    return res.status(400).json({ error: "Имя должно содержать минимум 2 символа" });
  }
  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Введите корректный email" });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль должен содержать минимум 6 символов" });
  }

  try {
    const existing = await db.query("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "Пользователь с таким email уже существует" });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await db.query(
      "INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email, balance, created_at",
      [name, email, passwordHash]
    );

    const user = result.rows[0];
    return res.status(201).json({ token: createToken(user.id), user });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Ошибка сервера при регистрации" });
  }
});

app.post("/api/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  if (!email || !password) {
    return res.status(400).json({ error: "Введите email и пароль" });
  }

  try {
    const result = await db.query("SELECT * FROM users WHERE email = $1", [email]);
    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Неверный email или пароль" });
    }

    const publicUser = await findUserById(user.id);
    return res.json({ token: createToken(user.id), user: publicUser });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Ошибка сервера при входе" });
  }
});

app.get("/api/profile", authenticateToken, async (req, res) => {
  try {
    const user = await findUserById(req.userId);
    if (!user) {
      return res.status(404).json({ error: "Пользователь не найден" });
    }
    return res.json({ user });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Не удалось загрузить профиль" });
  }
});

app.post("/api/deposit", authenticateToken, async (req, res) => {
  const amount = Number(req.body.amount);

  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) {
    return res.status(400).json({ error: "Сумма пополнения должна быть от 0.01 до 10000" });
  }

  const cents = Math.round(amount * 100);
  if (cents < 1) {
    return res.status(400).json({ error: "Минимальная сумма пополнения: 0.01" });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      "UPDATE users SET balance = balance + $1 / 100.0 WHERE id = $2 RETURNING id, name, email, balance, created_at",
      [cents, req.userId]
    );

    if (updated.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Пользователь не найден" });
    }

    await client.query(
      "INSERT INTO transactions (user_id, type, amount, description) VALUES ($1, 'deposit', $2 / 100.0, 'Пополнение игрового баланса')",
      [req.userId, cents]
    );

    await client.query("COMMIT");
    return res.json({ user: updated.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    return res.status(500).json({ error: "Не удалось пополнить баланс" });
  } finally {
    client.release();
  }
});

app.post("/api/play", authenticateToken, async (req, res) => {
  const bet = Number(req.body.bet);

  if (!Number.isFinite(bet) || bet <= 0 || bet > 10000) {
    return res.status(400).json({ error: "Ставка должна быть от 0.01 до 10000" });
  }

  const betCents = Math.round(bet * 100);
  if (betCents < 1) {
    return res.status(400).json({ error: "Минимальная ставка: 0.01" });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const userResult = await client.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [req.userId]);
    const user = userResult.rows[0];

    if (!user) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Пользователь не найден" });
    }

    const balanceCents = Math.round(Number(user.balance) * 100);
    if (balanceCents < betCents) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Недостаточно средств для ставки" });
    }

    const symbols = ["🍒", "🍋", "🍀", "7", "💎"];
    const reel = [
      symbols[Math.floor(Math.random() * symbols.length)],
      symbols[Math.floor(Math.random() * symbols.length)],
      symbols[Math.floor(Math.random() * symbols.length)]
    ];

    let multiplier = 0;
    if (reel[0] === reel[1] && reel[1] === reel[2]) {
      if (reel[0] === "💎") multiplier = 10;
      else if (reel[0] === "7") multiplier = 7;
      else if (reel[0] === "🍀") multiplier = 5;
      else if (reel[0] === "🍒") multiplier = 3;
      else multiplier = 2;
    } else if (reel[0] === reel[1] || reel[1] === reel[2] || reel[0] === reel[2]) {
      multiplier = 0.5;
    }

    const winCents = Math.round(betCents * multiplier);
    const finalCents = balanceCents - betCents + winCents;

    const updated = await client.query(
      "UPDATE users SET balance = $1 / 100.0 WHERE id = $2 RETURNING id, name, email, balance, created_at",
      [finalCents, req.userId]
    );

    await client.query(
      "INSERT INTO transactions (user_id, type, amount, description) VALUES ($1, 'game', $2 / 100.0, $3)",
      [req.userId, winCents - betCents, reel.join(" ")]
    );

    await client.query("COMMIT");

    return res.json({
      reel,
      bet: betCents / 100,
      win: winCents / 100,
      net: (winCents - betCents) / 100,
      user: updated.rows[0]
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    return res.status(500).json({ error: "Не удалось выполнить игру" });
  } finally {
    client.release();
  }
});

app.get("/api/transactions", authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT id, type, amount, description, created_at FROM transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50",
      [req.userId]
    );
    return res.json({ transactions: result.rows });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Не удалось загрузить историю" });
  }
});

app.get("/api/health", async (req, res) => {
  try {
    await db.query("SELECT 1");
    return res.json({ status: "ok", database: "connected" });
  } catch (error) {
    return res.status(500).json({ status: "error", database: "disconnected" });
  }
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Сервер запущен на http://localhost:${PORT}`);
});
