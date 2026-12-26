import { BrandPage } from './brand';
import { CampaignPage } from './campaign';
import { CalendarPage } from './calendar';
import { CampaignsPanel, NewCampaign } from './campaigns';
import { IssuePage, NewIssue } from './issue';
import { MediaPage } from './media';
import { NewsletterPage } from './newsletter';
import { NewNewsletter, NewslettersPanel } from './newsletters';
import { usePlace } from './parts';
import { Samples, SendMessage } from './send-message';
import { TemplatePage } from './template';
import { NewTemplate, TemplatesPanel } from './templates';

/** What writes or shows a content, loaded together when one of them is opened. */
export default function Studio({ panel }: { panel: string }) {
  const { open, params } = usePlace();
  if (open?.startsWith('cmp_')) return <CampaignPage key={open} campaignId={open} />;
  if (open?.startsWith('iss_')) return <IssuePage key={open} issueId={open} />;
  if (open?.startsWith('nwl_')) return <NewsletterPage key={open} newsletterId={open} />;
  if (open === 'new-newsletter') return <NewNewsletter />;
  if (open === 'new-issue') return <NewIssue />;
  if (open === 'calendar') return <CalendarPage back={panel === 'campaigns' ? 'Campaigns' : 'Newsletters'} />;
  if (open === 'new-campaign') return <NewCampaign />;
  if (open === 'send') return <SendMessage />;
  if (open === 'samples') return <Samples />;
  if (open?.startsWith('tpl_')) return <TemplatePage key={open} templateId={open} on={params.get('on')} />;
  if (open === 'new-template') return <NewTemplate />;
  if (open?.startsWith('brd_') || open === 'new-brand') return <BrandPage key={open} brandId={open === 'new-brand' ? null : open} />;
  if (open?.startsWith('med_')) return <MediaPage key={open} mediaId={open} />;
  return panel === 'campaigns' ? <CampaignsPanel /> : panel === 'newsletters' ? <NewslettersPanel /> : <TemplatesPanel />;
}
