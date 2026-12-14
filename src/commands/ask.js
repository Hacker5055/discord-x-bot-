import { SlashCommandBuilder } from 'discord.js';
import { adminUnavailable } from '../admin/index.js';
import { AI_TONES, MAX_AI_QUESTION } from '../community/assistant.js';

const toneNames = { auto: 'تلقائي', funny: 'خفيف الدم', serious: 'جدي' };

export const askCommand = {
  data: new SlashCommandBuilder().setName('ask').setDescription('اسأل BLACK Z في رد خاص. السؤال بيتبعت لـOpenAI؛ متكتبش بيانات خاصة.')
    .addStringOption((o) => o.setName('question').setDescription('سؤالك عن الأنمي أو أي موضوع مناسب، من غير أسرار').setRequired(true)
      .setMinLength(2).setMaxLength(MAX_AI_QUESTION))
    .addStringOption((o) => o.setName('tone').setDescription('اختار أسلوب الرد: تلقائي، خفيف أو جدي')
      .addChoices(...AI_TONES.map((value) => ({ name: toneNames[value], value }))))
    .addBooleanOption((o) => o.setName('spoilers').setDescription('اسمح بحرق القصة في الرد الخاص؛ الافتراضي بدون حرق')),
  run(i, { admin }) {
    if (!admin?.assistant) throw adminUnavailable();
    return admin.assistant.ask(i, { question: i.options.getString('question', true),
      tone: i.options.getString('tone'), spoilers: i.options.getBoolean('spoilers') });
  },
};
