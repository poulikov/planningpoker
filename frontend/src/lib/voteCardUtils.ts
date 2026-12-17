// Type for value categories used for color mapping
export type ValueCategory =
  | 'zero'
  | 'small'
  | 'medium'
  | 'large'
  | 'xlarge'
  | 'special'
  | 'low'
  | 'medium-confidence'
  | 'high'
  | 'unknown';

/**
 * Determine the category of a value for color mapping
 * Handles different scale types: numeric, t-shirt sizes, confidence levels
 */
export const getValueCategory = (value: string): ValueCategory => {
  // Special values
  if (value === '?' || value === '☕') return 'special';

  // T-shirt sizes
  const tshirtSizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
  if (tshirtSizes.includes(value)) {
    switch (value) {
      case 'XS': return 'zero';
      case 'S': return 'small';
      case 'M': return 'medium';
      case 'L': return 'large';
      case 'XL':
      case 'XXL': return 'xlarge';
      default: return 'special';
    }
  }

  // Confidence levels
  const confidenceMap: Record<string, ValueCategory> = {
    'Low': 'low',
    'Medium': 'medium-confidence',
    'High': 'high',
    'Unknown': 'unknown',
  };
  if (value in confidenceMap) {
    return confidenceMap[value];
  }

  // Numeric values (including fractions like '½')
  if (value === '0' || value === '½') return 'zero';

  const num = parseInt(value);
  if (isNaN(num)) return 'special';

  if (num <= 3) return 'small';
  if (num <= 8) return 'medium';
  if (num <= 13 || num <= 20) return 'large';
  return 'xlarge';
};

/**
 * Get color gradient based on value category
 */
export const getGradient = (category: ValueCategory): string => {
  switch (category) {
    case 'zero':
      return 'from-gray-300 to-gray-400';
    case 'small':
      return 'from-green-400 to-green-500';
    case 'medium':
    case 'medium-confidence':
      return 'from-yellow-400 to-yellow-500';
    case 'large':
      return 'from-orange-400 to-orange-500';
    case 'xlarge':
      return 'from-red-400 to-red-500';
    case 'low':
      return 'from-red-400 to-red-500';
    case 'high':
      return 'from-green-400 to-green-500';
    case 'unknown':
      return 'from-gray-400 to-gray-500';
    case 'special':
    default:
      return 'from-gray-200 to-gray-300';
  }
};

/**
 * Get text color based on value category for better contrast
 */
export const getTextColor = (category: ValueCategory): string => {
  switch (category) {
    case 'special':
      return 'text-gray-700';
    case 'unknown':
      return 'text-gray-600';
    default:
      return 'text-white';
  }
};

/**
 * Check if a value is a "voting" value (not a special one)
 * Used to filter values when selecting final estimate
 */
export const isVotingValue = (value: string): boolean => {
  const nonVotingValues = ['?', '☕', 'Unknown'];
  return !nonVotingValues.includes(value);
};
