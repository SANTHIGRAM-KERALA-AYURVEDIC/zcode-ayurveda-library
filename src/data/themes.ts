import type { PillarKey } from './articles';

/**
 * The permanent editorial layer of each theme page.
 *
 * These cards are orientation, not news: they are the same on every visit, and
 * they are deliberately separate from the library list below them, which does
 * change as records are added. Copy follows ayurvedalibrary.org's theme pages;
 * the imagery comes from the assets the user collected for this purpose.
 */

export type PlaceholderIcon = 'star' | 'document' | 'bulb' | 'shield' | 'scroll' | 'route' | 'people';

export interface ThemeCard {
  title: string;
  text: string;
  /** A real destination: a pre-filled library search for the card's topic. */
  href: string;
  image?: string;
  imageAlt?: string;
  /** Cards without artwork get a designed panel instead of a broken image. */
  placeholder?: { icon: PlaceholderIcon; gradient: string };
}

export interface ThemeGuide {
  eyebrow: string;
  heading: string;
  lead: string;
  /** Optional local hero artwork. Falls back to the pillar image in the page hero. */
  heroImage?: string;
  cards: ThemeCard[];
}

const search = (q: string) => `/search/?q=${encodeURIComponent(q)}`;

export const THEME_GUIDES: Record<PillarKey, ThemeGuide> = {
  explore: {
    eyebrow: 'Theme guide',
    heading: 'Six pillars of Ayurvedic knowledge',
    lead: 'The foundational themes that form the bedrock of Ayurvedic wisdom.',
    heroImage: '/api/assets/goal/themes/explore-hero-1.webp',
    cards: [
      {
        title: 'History',
        text: 'Delve into the glorious history, origin and timeline of the most profound healing system.',
        href: search('history of ayurveda'),
        image: '/api/assets/goal/themes/history.webp',
        imageAlt: 'Hands turning the pages of an Ayurvedic manuscript',
      },
      {
        title: 'Philosophy',
        text: '“Every science begins as philosophy and ends as an art.” Understand the foundational principles.',
        href: search('ayurveda philosophy'),
        image: '/api/assets/goal/themes/philosophy.webp',
        imageAlt: 'A glowing Ayurvedic mandala',
      },
      {
        title: 'Perception',
        text: 'Explore how Ayurveda perceives health, disease, and the interconnectedness of life.',
        href: search('ayurveda perception of health'),
        image: '/api/assets/goal/themes/perception.webp',
        imageAlt: 'Signposts pointing to myths and facts in a forest',
      },
      {
        title: 'Practice',
        text: 'The fundamental tenet: each person is unique. Learn how that shapes practical care.',
        href: search('ayurveda clinical practice'),
        image: '/api/assets/goal/themes/practice.webp',
        imageAlt: 'A classical bronze relief of an Ayurvedic treatment scene',
      },
      {
        title: 'Whole-system approach',
        text: 'Whole-system thinking and individualised care form the core of Ayurvedic healing.',
        href: search('whole systems ayurveda'),
        image: '/api/assets/goal/themes/whole-system.webp',
        imageAlt: 'The eight dimensions of wellness',
      },
      {
        title: 'Visionaries',
        text: 'Meet the legendary scholars who compiled the vast treasure of Ayurvedic wisdom.',
        href: search('charaka sushruta vagbhata'),
        image: '/api/assets/goal/themes/visionaries.webp',
        imageAlt: 'A collage of Ayurvedic scholars and sages',
      },
    ],
  },

  evidence: {
    eyebrow: 'Theme guide',
    heading: 'Bridging evidence & practice',
    lead: 'Connecting evidence raises awareness, enriches perspectives and prompts meaningful use of evidence to align Ayurvedic research, policy and practice.',
    heroImage: '/api/assets/goal/themes/connect-1.webp',
    cards: [
      {
        title: 'Evidence framework',
        text: 'Scientific method integrated with traditional Ayurvedic knowledge systems.',
        href: search('evidence framework ayurveda'),
        image: '/api/assets/goal/themes/connect-1.webp',
        imageAlt: 'Word cloud of the Ayurvedic evidence framework',
      },
      {
        title: 'Clinical outcomes',
        text: 'Peer-reviewed studies demonstrating the efficacy of Ayurvedic interventions.',
        href: search('clinical outcomes ayurveda'),
        image: '/api/assets/goal/themes/connect-5.webp',
        imageAlt: 'Word cloud of real-world evidence',
      },
      {
        title: 'Research methods',
        text: 'Rigorous methodologies adapted for studying traditional medicine systems.',
        href: search('ayurveda research methodology'),
        image: '/api/assets/goal/themes/connect-4.webp',
        imageAlt: 'Word cloud of evidence translation',
      },
      {
        title: 'Data integration',
        text: 'Combining classical texts with modern clinical databases.',
        href: search('data integration ayurveda'),
        image: '/api/assets/goal/themes/connect-2.webp',
        imageAlt: 'Word cloud of evidence collection',
      },
      {
        title: 'Evidence synthesis',
        text: 'Systematic reviews and meta-analyses of Ayurvedic research.',
        href: search('systematic review ayurveda'),
        image: '/api/assets/goal/themes/connect-3.webp',
        imageAlt: 'Word cloud of evidence gaps',
      },
      {
        title: 'Publications database',
        text: 'A comprehensive collection of peer-reviewed Ayurvedic research papers.',
        href: search('ayurveda publications'),
        image: '/api/assets/goal/themes/connect-6.webp',
        imageAlt: 'Word cloud of web resources',
      },
    ],
  },

  innovation: {
    eyebrow: 'Theme guide',
    heading: 'Technology meets tradition',
    lead: 'Health care is evolving rapidly; technology can help design the shift from “sick care” to “health care” while keeping Ayurveda’s wisdom intact.',
    heroImage: '/api/assets/goal/themes/innovation-1.webp',
    cards: [
      {
        title: 'Digital transformation',
        text: 'Leveraging technology to preserve and propagate Ayurvedic knowledge globally.',
        href: search('digital transformation ayurveda'),
        image: '/api/assets/goal/themes/innovation-2.webp',
        imageAlt: 'Digital transformation of Ayurvedic knowledge',
      },
      {
        title: 'Modern research',
        text: 'Applying contemporary scientific methods to validate traditional practices.',
        href: search('modern research ayurveda'),
        image: '/api/assets/goal/themes/innovation-1.webp',
        imageAlt: 'A green leaf resting on a circuit board',
      },
      {
        title: 'Innovation lab',
        text: 'Experimental approaches combining ancient wisdom with modern science.',
        href: search('ayurveda innovation'),
        image: '/api/assets/goal/themes/innovation-4.webp',
        imageAlt: 'Illustration for the Global Prakriti Project',
      },
      {
        title: 'Data visualisation',
        text: 'Interactive tools for exploring complex Ayurvedic pharmacology data.',
        href: search('ayurveda data visualisation'),
        image: '/api/assets/goal/themes/innovation-5.webp',
        imageAlt: 'Visualising Ayurvedic data',
      },
      {
        title: 'Ayurceuticals',
        text: 'Modern delivery systems for traditional Ayurvedic formulations.',
        href: search('ayurceuticals'),
        image: '/api/assets/goal/themes/innovation-ayurceuticals.webp',
        imageAlt: 'Ayurceuticals and modern delivery systems',
      },
      {
        title: 'Predictive analytics',
        text: 'AI and machine learning applications in Ayurvedic practice.',
        href: search('predictive analytics ayurveda'),
        image: '/api/assets/goal/themes/innovation-3.webp',
        imageAlt: 'Big-data analytics visualisation',
      },
    ],
  },

  integration: {
    eyebrow: 'Theme guide',
    heading: 'Key integration themes',
    lead: 'A framework for action and the emerging challenges of integrating Ayurveda into affordable, holistic health care.',
    cards: [
      {
        title: 'Burden of chronic disease',
        text: 'Chronic diseases account for approximately 75% of the nation’s aggregate healthcare burden.',
        href: search('chronic disease ayurveda'),
        image: '/api/assets/goal/themes/chronic-disease.webp',
        imageAlt: 'The burden of chronic disease',
      },
      {
        title: 'Healing-oriented care',
        text: 'Increasing dissatisfaction with existing healthcare has rekindled interest in holistic approaches.',
        href: search('healing oriented care'),
        image: '/api/assets/goal/themes/healing-care.webp',
        imageAlt: 'Healing-oriented care',
      },
      {
        title: 'Quality & safety',
        text: 'Ayurveda has a well-developed pharmacology with more than 1,700 medicinal plants documented in classical texts.',
        href: search('ayurveda quality safety'),
        image: '/api/assets/goal/themes/quality-safety.webp',
        imageAlt: 'Ayurvedic herbs under a microscope and in petri dishes',
      },
      {
        title: 'Regulations',
        text: 'Appropriate regulatory frameworks can increase credibility and accessibility for integrative care.',
        href: search('ayurveda regulation'),
        image: '/api/assets/goal/themes/regulations.webp',
        imageAlt: 'Hands on a keyboard overlaid with compliance and regulation words',
      },
      {
        title: 'Policy & practice',
        text: 'Real-world applications and policy frameworks that support the integration of Ayurvedic medicine.',
        href: search('ayurveda policy practice'),
        image: '/api/assets/goal/themes/planning-policy.webp',
        imageAlt: 'A hand holding a glowing leaf emblem in a digital network',
      },
      {
        title: 'Diversity & equity',
        text: 'Promoting equitable access to traditional medicine within national health systems.',
        href: search('ayurveda equity access'),
        image: '/api/assets/goal/themes/diversity-equity.webp',
        imageAlt: 'Fingerprints in several colours',
      },
    ],
  },
};
