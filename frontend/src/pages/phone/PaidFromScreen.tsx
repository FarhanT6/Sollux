import { Screen } from '../../ios';
import PaidFrom from '../../components/payments/PaidFrom';

/** On a phone: the bills paid from each bank account and card (Payments → Bills paid). */
export default function PaidFromScreen() {
  return <Screen title="Bills paid" back><PaidFrom /></Screen>;
}
