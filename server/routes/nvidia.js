import express from 'express';

const router = express.Router();

const getConfig = () => ({
  apiKey: process.env.NVIDIA_API_KEY,
  baseUrl: process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1'
});

const makeRequest = async (endpoint, body, method = 'POST') => {
  const config = getConfig();
  if (!config.apiKey) {
    throw new Error('NVIDIA API key not configured on server');
  }

  const url = `${config.baseUrl.replace(/\/+$/, '')}${endpoint}`;
  const response = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.apiKey.trim()}`
    },
    body: method !== 'GET' ? JSON.stringify(body) : undefined
  });

  const data = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    parsed = { raw: data };
  }

  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}: ${data.slice(0, 200)}`);
    error.status = response.status;
    error.response = parsed;
    throw error;
  }

  return parsed;
};

router.post('/chat/completions', async (req, res) => {
  try {
    const { model, messages, temperature, max_tokens, ...rest } = req.body;

    if (!model) {
      return res.status(400).json({ error: 'Model is required' });
    }

    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: 'Messages array is required' });
    }

    const result = await makeRequest('/chat/completions', {
      model,
      messages,
      temperature: temperature ?? 0.3,
      max_tokens: max_tokens ?? 1024,
      ...rest
    });

    res.json(result);
  } catch (error) {
    console.error('[NVIDIA Proxy] Chat completion error:', error.message);
    res.status(error.status || 500).json({
      error: error.message,
      details: error.response
    });
  }
});

router.get('/models', async (req, res) => {
  try {
    const result = await makeRequest('/models', {}, 'GET');
    res.json(result);
  } catch (error) {
    console.error('[NVIDIA Proxy] Models list error:', error.message);
    res.status(error.status || 500).json({
      error: error.message,
      details: error.response
    });
  }
});

router.get('/test-connection', async (req, res) => {
  try {
    const config = getConfig();
    if (!config.apiKey) {
      return res.status(500).json({ success: false, message: 'NVIDIA API key not configured on server' });
    }

    // Test by listing available models
    const result = await makeRequest('/models', {}, 'GET');
    
    res.json({
      success: true,
      message: 'Connected to NVIDIA NIM via backend proxy',
      corsBlocked: false,
      models: result.data?.map(m => m.id) || []
    });
  } catch (error) {
    console.error('[NVIDIA Proxy] Test connection error:', error.message);
    res.status(error.status || 500).json({
      success: false,
      message: error.message,
      corsBlocked: false
    });
  }
});

export default router;