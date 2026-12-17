import { cn } from '../lib/utils';
import { getGradient, getTextColor, getValueCategory } from '../lib/voteCardUtils';

interface VoteCardProps {
  value: string;
  isSelected: boolean;
  onClick: () => void;
  disabled?: boolean;
  compact?: boolean;
}

export const VoteCard = ({ value, isSelected, onClick, disabled, compact }: VoteCardProps) => {
  const category = getValueCategory(value);
  const gradient = getGradient(category);
  const textColor = getTextColor(category);

  // Determine text size based on content length and compact mode
  const getTextSize = () => {
    const length = value.length;
    if (compact) {
      if (length > 5) return 'text-[9px] leading-tight';
      if (length > 3) return 'text-[10px]';
      return 'text-xs';
    }
    // Normal mode
    if (length > 5) return 'text-xs leading-tight px-1';
    if (length > 3) return 'text-sm';
    if (length > 2) return 'text-lg';
    return 'text-2xl';
  };

  // Determine card size based on content length
  const getCardSize = () => {
    if (compact) {
      return value.length > 5 ? 'w-14 h-14' : 'w-12 h-12';
    }
    return value.length > 5 ? 'w-24 h-20' : 'w-20 h-20';
  };

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'relative rounded-xl bg-gradient-to-br shadow-md',
        'transition-all duration-200 hover:scale-105 hover:shadow-lg',
        'flex items-center justify-center font-bold text-center',
        'active:scale-95',
        gradient,
        getCardSize(),
        getTextSize(),
        isSelected && 'ring-4 ring-primary-500 scale-110 shadow-xl',
        disabled && 'opacity-50 cursor-not-allowed hover:scale-100'
      )}
    >
      <span className={cn('drop-shadow-md', textColor)}>
        {value}
      </span>
    </button>
  );
};
