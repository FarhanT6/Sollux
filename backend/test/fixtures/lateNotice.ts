/** A made-up water district late notice in the Vista Irrigation District / InfoSend layout (text layer). */
export const lateNoticeText = (o: { acct?: string; mailed?: string; cutoff?: string; ending?: string; penalty?: string; total?: string; tags?: boolean } = {}) => {
  const { acct = '1234-5678-01', mailed = '11/10/2026', cutoff = '12/2/2026', ending = '412.30', penalty = '20.00', total = '432.30', tags = true } = o;
  return [
    `[Record*VI11110A*101*${acct}*KEY=${acct}*Index]`, 'Account: Service Address:',
    `SAMPLE HOLDINGS LLC 1200 ELM GROVE LN RIVERSIDE CA 92501 SAMPLE ${acct}`, '1200 ELM GROVE LN',
    `${ending} ${penalty}`, '', total, '', `${mailed}${total}SAMPLE HOLDINGS LLC`, '<InfoSend>',
    ...(tags ? [`<A:CUTOFF_DT>${cutoff}</A:CUTOFF_DT> <A:NO>${acct}</A:NO> <A:SERVICE_ADDR></A:SERVICE_ADDR> <A:TOT_LATE_BAL>${total}</A:TOT_LATE_BAL> </InfoSend>`] : []),
    'GNIDNE', 'ECNALAB NO TSAL LLIB LATE PAYMENT PENALTY',
    'This is a reminder that we have not received payment on your water account. Please be aware that if your payment is not received by 5:00 PM , your water service will be discontinued until payment is received.',
    'Billing Inquiries Call: 760-597-3120 VID Website: www.vidwater.org',
    '* * * * * L A T E N O T I C E * * * * *', 'THE LATE FEE CAN BE PAID ON THE NEXT REGULAR CYCLE BILLING',
    cutoff,
    'To avoid having your water service discontinued and incurring additional fees, please pay your bill immediately. However, this will result in a $49.00 fee if FedEx delivers OR a $91.00 fee if VID delivers as well as an additional $204.00 if water service is disconnected.',
    'Account Number Date Mailed Due Date Balance Due', 'PAST DUE',
  ].join('\n');
};
