import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  Res,
  ParseUUIDPipe,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiQuery } from '@nestjs/swagger';
import { SessionService } from './session.service';
import { QrTokenService } from './qr-token.service';
import { CreateSessionDto, SessionResponseDto, QRCodeResponseDto } from './dto';
import { Session } from './entities/session.entity';
import { RequireRole, Public } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';

@ApiTags('sessions')
@Controller('sessions')
export class SessionController {
  constructor(
    private readonly sessionService: SessionService,
    private readonly qrTokenService: QrTokenService,
  ) {}

  private transformSession(session: Session): SessionResponseDto {
    return {
      id: session.id,
      name: session.name,
      status: session.status,
      phone: session.phone,
      pushName: session.pushName,
      connectedAt: session.connectedAt,
      lastActive: session.lastActiveAt,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  @Post()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Create a new WhatsApp session' })
  @ApiResponse({ status: 201, description: 'Session created', type: SessionResponseDto })
  @ApiResponse({ status: 409, description: 'Session name already exists' })
  async create(@Body() dto: CreateSessionDto): Promise<SessionResponseDto> {
    const session = await this.sessionService.create(dto);
    return this.transformSession(session);
  }

  @Get()
  @ApiOperation({ summary: 'List all sessions' })
  @ApiResponse({ status: 200, description: 'List of sessions', type: [SessionResponseDto] })
  async findAll(): Promise<SessionResponseDto[]> {
    const sessions = await this.sessionService.findAll();
    return sessions.map(s => this.transformSession(s));
  }

  @Get('stats/overview')
  @ApiOperation({ summary: 'Get session statistics for multi-session monitoring' })
  @ApiResponse({ status: 200, description: 'Session statistics' })
  async getStats(): Promise<{
    total: number;
    active: number;
    ready: number;
    disconnected: number;
    byStatus: Record<string, number>;
    memoryUsage: { heapUsed: number; heapTotal: number; rss: number };
  }> {
    return this.sessionService.getStats();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get session by ID' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Session details', type: SessionResponseDto })
  @ApiResponse({ status: 404, description: 'Session not found' })
  async findOne(@Param('id') id: string): Promise<SessionResponseDto> {
    const session = await this.sessionService.findOne(id);
    return this.transformSession(session);
  }

  @Get(':id/status')
  @Public()
  @ApiOperation({ summary: 'Get session status (public — used by QR scan page)' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Session status' })
  async getStatus(@Param('id') id: string): Promise<{ status: string }> {
    const session = await this.sessionService.findOne(id);
    return { status: session.status };
  }

  @Delete(':id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a session' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 204, description: 'Session deleted' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  async delete(@Param('id') id: string): Promise<void> {
    await this.sessionService.delete(id);
  }

  @Post(':id/start')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Start a session and initialize WhatsApp connection' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Session started', type: SessionResponseDto })
  @ApiResponse({ status: 400, description: 'Session already started' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  async start(@Param('id') id: string): Promise<SessionResponseDto> {
    const session = await this.sessionService.start(id);
    return this.transformSession(session);
  }

  @Post(':id/stop')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Stop a session and disconnect WhatsApp' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Session stopped', type: SessionResponseDto })
  @ApiResponse({ status: 404, description: 'Session not found' })
  async stop(@Param('id') id: string): Promise<SessionResponseDto> {
    const session = await this.sessionService.stop(id);
    return this.transformSession(session);
  }

  @Get(':id/qr')
  @ApiOperation({ summary: 'Get QR code as JSON (data URL)' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'QR code data URL', type: QRCodeResponseDto })
  @ApiResponse({ status: 400, description: 'QR code not ready or session already authenticated' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  async getQRCode(@Param('id') id: string): Promise<QRCodeResponseDto> {
    return this.sessionService.getQRCode(id);
  }

  @Get(':id/qr/link')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Get a short-lived, browser-openable QR scan URL (signed token)' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Tokenized scan URL and its expiry' })
  getQRScanLink(@Param('id', new ParseUUIDPipe()) id: string): {
    scanUrl: string;
    imageUrl: string;
    expiresAt: string;
  } {
    const { token, expiresAt } = this.qrTokenService.issue(id);
    return {
      scanUrl: `/api/sessions/${id}/qr/scan?token=${token}`,
      imageUrl: `/api/sessions/${id}/qr/image?token=${token}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  @Get(':id/qr/image')
  @Public()
  @ApiOperation({ summary: 'Get QR code as PNG image — requires the signed token from /qr/link' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiQuery({ name: 'token', description: 'Signed token from /qr/link' })
  @ApiResponse({ status: 200, description: 'PNG image', content: { 'image/png': {} } })
  @ApiResponse({ status: 400, description: 'QR code not ready' })
  @ApiResponse({ status: 401, description: 'Missing or invalid token' })
  async getQRImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('token') token: string,
    @Res() res: Response,
  ): Promise<void> {
    this.qrTokenService.verify(id, token);
    const imgBuffer = await this.sessionService.getQRImage(id);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', imgBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.end(imgBuffer);
  }

  @Get(':id/qr/scan')
  @Public()
  @ApiOperation({ summary: 'Browser QR page (auto-refreshes) — requires the signed token from /qr/link' })
  @ApiParam({ name: 'id', description: 'Session ID' })
  @ApiQuery({ name: 'token', description: 'Signed token from /qr/link' })
  @ApiResponse({ status: 200, description: 'HTML page with scannable QR' })
  @ApiResponse({ status: 401, description: 'Missing or invalid token' })
  getQRScanPage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('token') token: string,
    @Res() res: Response,
  ): void {
    this.qrTokenService.verify(id, token);
    const tokenParam = encodeURIComponent(token);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Scan QR — Session ${id}</title>
  <style>
    body { font-family: sans-serif; display:flex; flex-direction:column; align-items:center;
           justify-content:center; min-height:100vh; margin:0; background:#f0f2f5; }
    h2 { color:#25d366; margin-bottom:8px; }
    p { color:#555; margin:4px 0 20px; font-size:14px; }
    img { border:4px solid #25d366; border-radius:12px; width:280px; height:280px;
          box-shadow:0 4px 20px rgba(0,0,0,.15); }
    #status { margin-top:16px; font-size:14px; color:#888; }
    button { margin-top:18px; padding:10px 20px; font-size:14px; cursor:pointer; color:#fff;
             background:#25d366; border:none; border-radius:8px; }
    button:hover { background:#1da851; }
  </style>
</head>
<body>
  <h2>WhatsApp QR Code</h2>
  <p>Open WhatsApp → Linked Devices → Link a Device and scan this code</p>
  <img id="qr" src="/api/sessions/${id}/qr/image?token=${tokenParam}&t=${Date.now()}" alt="QR Code">
  <div id="status">Waiting for you to scan…</div>
  <button id="checkBtn" type="button">Check status</button>
  <script>
    var done = false;

    // Map a session status to a clear, human message + styling.
    function render(status) {
      var s = document.getElementById('status');
      var qr = document.getElementById('qr');
      s.style.fontWeight = 'bold';
      switch (status) {
        case 'ready':
          done = true; qr.style.display = 'none';
          s.textContent = '✅ Logged in successfully — you can close this tab.';
          s.style.color = '#25d366';
          break;
        case 'authenticating':
          s.textContent = '🔄 Scan detected — finishing login, please wait…';
          s.style.color = '#555'; s.style.fontWeight = 'normal';
          break;
        case 'failed':
          done = true; qr.style.display = 'none';
          s.textContent = '❌ Login failed. Restart the session and try scanning again.';
          s.style.color = '#d32f2f';
          break;
        case 'disconnected':
          done = true; qr.style.display = 'none';
          s.textContent = '⚠️ Session disconnected — restart it to scan again.';
          s.style.color = '#d32f2f';
          break;
        default: // qr_ready, initializing
          s.textContent = '⏳ Waiting for you to scan…';
          s.style.color = '#888'; s.style.fontWeight = 'normal';
      }
    }

    function checkSessionStatus() {
      return fetch('/api/sessions/${id}/status')
        .then(function(r) { return r.json(); })
        .then(function(data) {
          render(data.status);
          if (done) { clearInterval(statusPoll); clearInterval(qrRefresh); }
        })
        .catch(function() {
          document.getElementById('status').textContent = '⚠️ Could not reach the server.';
        });
    }

    document.getElementById('checkBtn').addEventListener('click', checkSessionStatus);

    // Auto-poll every 2s so the page reacts within ~2s of a successful scan OR a failure.
    var statusPoll = setInterval(function() { if (!done) checkSessionStatus(); }, 2000);

    // Refresh the QR image periodically (WhatsApp rotates the code ~every 20s).
    var qrRefresh = setInterval(function() {
      if (done) return;
      var img = document.getElementById('qr');
      var newSrc = '/api/sessions/${id}/qr/image?token=${tokenParam}&t=' + Date.now();
      var tmp = new Image();
      tmp.onload = function() { img.src = newSrc; };
      tmp.src = newSrc;
    }, 20000);

    checkSessionStatus();
  </script>
</body>
</html>`);
  }
}
