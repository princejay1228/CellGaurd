import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import nvidiaRoutes from './routes/nvidia.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true
}));
app.use(express.json());

app.use('/api/nvidia', nvidiaRoutes);

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

app.listen(PORT, () => {
  console.log(`CellGuard backend running on http://localhost:${PORT}`);
});