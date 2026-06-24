import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Session } from './entities/session.entity';
import { SessionService } from './session.service';
import { SessionController } from './session.controller';
import { QrTokenService } from './qr-token.service';

@Module({
  imports: [TypeOrmModule.forFeature([Session], 'data')],
  controllers: [SessionController],
  providers: [SessionService, QrTokenService],
  exports: [SessionService],
})
export class SessionModule {}
