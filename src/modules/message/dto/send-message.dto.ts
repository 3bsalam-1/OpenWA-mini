import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  MaxLength,
  IsOptional,
  IsBoolean,
  IsInt,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Per-request typing overrides. Bounds are enforced here because an unbounded
 * maxMs from an API caller is a self-inflicted DoS on the worker handling it.
 */
export class TypingOverridesDto {
  @ApiPropertyOptional({ description: 'Enable typing simulation for this message', example: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Typing speed in words per minute', minimum: 10, maximum: 200, example: 45 })
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(200)
  wpm?: number;

  @ApiPropertyOptional({ description: 'Minimum typing time per chunk in ms', minimum: 0, maximum: 30000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30000)
  minMs?: number;

  @ApiPropertyOptional({
    description: 'Maximum TOTAL simulation time for this send (pre-delay + all chunks), in ms',
    minimum: 0,
    maximum: 30000,
    example: 12000,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30000)
  maxMs?: number;

  @ApiPropertyOptional({ description: 'Split long text into several bubbles', example: false })
  @IsOptional()
  @IsBoolean()
  chunk?: boolean;
}

export class SendTextMessageDto {
  @ApiProperty({ example: '966512345678@c.us' })
  @IsString()
  @IsNotEmpty()
  chatId: string;

  @ApiProperty({ example: 'Your OTP is: 482910', maxLength: 4096 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  text: string;

  @ApiPropertyOptional({ description: 'Per-request typing-simulation overrides', type: TypingOverridesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => TypingOverridesDto)
  typing?: TypingOverridesDto;
}

export class MessageResponseDto {
  @ApiProperty({
    example: 'true_966512345678@c.us_3EB0123456789',
    description: 'ID of the first (or only) message sent',
  })
  messageId: string;

  @ApiProperty({ example: 1706868000 })
  timestamp: number;

  @ApiPropertyOptional({
    description: 'All message IDs, one per chunk. Present only when typing simulation ran.',
    type: [String],
  })
  messageIds?: string[];

  @ApiPropertyOptional({ description: 'Total simulated typing time in ms', example: 4200 })
  typingMs?: number;

  @ApiPropertyOptional({ description: 'Number of bubbles the text was sent as', example: 2 })
  chunks?: number;
}
