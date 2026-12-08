<?php
/**
 * Plugin Name:       Kosick Chat Lead Handoff
 * Description:       Lets the kosick.com website email AI Chat Assistant leads itself (Supabase + Resend) instead of this site, without either sending twice. Kosick only: install it on staging.kosick.com, never on a client site.
 * Version:           1.0.1
 * Requires at least: 5.7
 * Requires PHP:      7.4
 * Author:            Kosick Communications
 * License:           Proprietary
 *
 * How it works
 *
 * The website's chat routes (/api/chat/, /api/chat/lead/) relay to the AI Chat Assistant's
 * aca/v1/chat and aca/v1/lead. In live mode they add the header X-Kosick-Lead-Handoff with a
 * shared secret. For a request carrying the right secret, this plugin:
 *
 *   1. stops the AI Chat Assistant's own "New chat lead" email (pre_wp_mail) for that request only;
 *   2. marks each lead created in that request as handed over (meta _kc_handoff), and records
 *      _aca_notified as "website" instead of "sent";
 *   3. answers with X-Kosick-Lead-Handoff: accepted, so the website knows the email is its job.
 *      For a lead created before the handoff (WordPress already emailed it) it answers "wordpress",
 *      and the website sends nothing for it.
 *
 * Requests without the secret (the widget on this site, another site, anything else) are not
 * touched: WordPress emails their leads as before. Deactivating this plugin restores the old
 * behaviour at once: WordPress emails every lead, and the website, no longer seeing "accepted",
 * emails none.
 *
 * Lead recovery: GET /wp-json/kc-lead-handoff/v1/leads?env=production lists handed-over leads
 * (secret required), so the website's retry job can record and email any lead it missed. Each lead
 * remembers which website environment took it over (X-Kosick-Lead-Handoff-Env: production or
 * preview), and the list returns only that environment's leads: production never recovers, and so
 * never emails, a lead a Preview test created. POST
 * /wp-json/kc-lead-handoff/v1/notified records that the website emailed a lead it could not store,
 * so recovery does not email it twice.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

final class KC_Lead_Handoff {

	const VERSION        = '1.0.1';
	const OPTION_SECRET  = 'kc_lead_handoff_secret';
	const OPTION_LAST    = 'kc_lead_handoff_last_lead';
	const HEADER         = 'X-Kosick-Lead-Handoff';
	const NS             = 'kc-lead-handoff/v1';
	const META_HANDOFF   = '_kc_handoff';
	const META_EMAIL     = '_kc_website_email';
	const META_ENV       = '_kc_handoff_env';
	const ENV_HEADER     = 'X-Kosick-Lead-Handoff-Env';
	const LEAD_POST_TYPE = 'aca_lead';
	const MIN_SECRET     = 32;

	/** Routes whose lead email the website may take over. */
	const ROUTES = array( '/aca/v1/chat', '/aca/v1/lead' );

	/** True while handling a request to ROUTES that carries the right secret. */
	private static $active = false;

	/** Lead emails stood down in this request. */
	private static $suppressed = 0;

	/** The website environment handing over this request's leads: production or preview. */
	private static $env = 'production';

	public static function init() {
		add_filter( 'rest_request_before_callbacks', array( __CLASS__, 'before_callbacks' ), 10, 3 );
		add_filter( 'pre_wp_mail', array( __CLASS__, 'pre_wp_mail' ), 10, 2 );
		add_action( 'wp_insert_post', array( __CLASS__, 'on_insert_post' ), 10, 3 );
		add_action( 'added_post_meta', array( __CLASS__, 'on_post_meta' ), 10, 4 );
		add_action( 'updated_post_meta', array( __CLASS__, 'on_post_meta' ), 10, 4 );
		add_filter( 'rest_post_dispatch', array( __CLASS__, 'post_dispatch' ), 10, 3 );
		add_action( 'rest_api_init', array( __CLASS__, 'register_routes' ) );
		add_action( 'admin_menu', array( __CLASS__, 'admin_menu' ) );
		add_action( 'admin_init', array( __CLASS__, 'register_setting' ) );
	}

	// -----------------------------------------------------------------------------------------
	// The shared secret
	// -----------------------------------------------------------------------------------------

	/** The secret: KC_LEAD_HANDOFF_SECRET in wp-config.php if defined, else the setting. */
	public static function secret() {
		if ( defined( 'KC_LEAD_HANDOFF_SECRET' ) && is_string( KC_LEAD_HANDOFF_SECRET ) ) {
			return trim( KC_LEAD_HANDOFF_SECRET );
		}
		$value = get_option( self::OPTION_SECRET, '' );
		return is_string( $value ) ? trim( $value ) : '';
	}

	/** Whether a header value is the secret. Never true while no usable secret is set. */
	public static function secret_matches( $given ) {
		$secret = self::secret();
		if ( strlen( $secret ) < self::MIN_SECRET || ! is_string( $given ) || '' === $given ) {
			return false;
		}
		return hash_equals( $secret, trim( $given ) );
	}

	private static function request_has_secret( $request ) {
		return $request instanceof WP_REST_Request && self::secret_matches( $request->get_header( self::HEADER ) );
	}

	// -----------------------------------------------------------------------------------------
	// The handoff
	// -----------------------------------------------------------------------------------------

	/** Turns the handoff on for a chat or lead request that carries the secret. */
	public static function before_callbacks( $response, $handler, $request ) {
		self::$active     = false;
		self::$suppressed = 0;
		self::$env        = 'production';
		if ( $request instanceof WP_REST_Request
			&& in_array( untrailingslashit( $request->get_route() ), self::ROUTES, true )
			&& self::request_has_secret( $request ) ) {
			self::$active = true;
			self::$env    = self::clean_env( $request->get_header( self::ENV_HEADER ) );
		}
		return $response;
	}

	/**
	 * Stands down the AI Chat Assistant's lead email during a handoff request. Its subject is
	 * "[<site name>] New chat lead: <name>" (ACA_Leads::send_notification); any other email,
	 * such as a monitoring alert, is sent as usual.
	 */
	public static function pre_wp_mail( $return, $atts ) {
		if ( null !== $return || ! self::$active ) {
			return $return;
		}
		$subject = isset( $atts['subject'] ) && is_string( $atts['subject'] ) ? $atts['subject'] : '';
		if ( preg_match( '/^\[[^\]]*\] New chat lead: /', $subject ) ) {
			++self::$suppressed;
			return true; // Reported as sent to the caller; nothing is sent.
		}
		return $return;
	}

	/** Marks a lead created during a handoff request as the website's to email. */
	public static function on_insert_post( $post_id, $post, $update ) {
		if ( ! self::$active || $update || ! $post || self::LEAD_POST_TYPE !== $post->post_type ) {
			return;
		}
		update_post_meta( $post_id, self::META_HANDOFF, gmdate( 'c' ) );
		update_post_meta( $post_id, self::META_ENV, self::$env );
		update_option( self::OPTION_LAST, gmdate( 'c' ), false );
	}

	/** Records "website" instead of the plugin's "sent" for a lead whose email was handed over. */
	public static function on_post_meta( $meta_id, $post_id, $meta_key, $meta_value ) {
		if ( '_aca_notified' !== $meta_key || 'website' === $meta_value || ! self::$active ) {
			return;
		}
		if ( '' !== (string) get_post_meta( $post_id, self::META_HANDOFF, true ) ) {
			update_post_meta( $post_id, '_aca_notified', 'website' );
		}
	}

	/**
	 * Tells the website whether the lead in this answer is its to email: "accepted" for a lead
	 * handed over (or an answer with no lead), "wordpress" for a lead WordPress emailed itself.
	 */
	public static function post_dispatch( $result, $server, $request ) {
		if ( ! self::$active || ! ( $result instanceof WP_REST_Response ) ) {
			self::$active = false;
			return $result;
		}
		$verdict = 'accepted';
		$post_id = self::lead_in_response( $result->get_data() );
		if ( $post_id > 0 && '' === (string) get_post_meta( $post_id, self::META_HANDOFF, true ) ) {
			$verdict = 'wordpress';
		}
		$result->header( self::HEADER, $verdict );
		self::$active = false;
		return $result;
	}

	/** "preview" only when said so exactly; anything else is production. */
	public static function clean_env( $value ) {
		return ( is_string( $value ) && 'preview' === strtolower( trim( $value ) ) ) ? 'preview' : 'production';
	}

	/** The environment that took a lead over. Leads handed over before environments existed count as production. */
	public static function lead_env( $post_id ) {
		$env = (string) get_post_meta( $post_id, self::META_ENV, true );
		return '' === $env ? 'production' : self::clean_env( $env );
	}

	/** The lead post a chat or lead answer refers to, or 0. */
	private static function lead_in_response( $data ) {
		if ( ! is_array( $data ) ) {
			return 0;
		}
		foreach ( array( 'leadId', 'lead_id' ) as $field ) {
			if ( ! isset( $data[ $field ] ) ) {
				continue;
			}
			$post_id = self::find_lead( $data[ $field ] );
			if ( $post_id > 0 ) {
				return $post_id;
			}
		}
		return 0;
	}

	/** A lead post id from its post id or its public "lead_" id, or 0. */
	public static function find_lead( $id ) {
		if ( is_int( $id ) || ( is_string( $id ) && ctype_digit( $id ) ) ) {
			$post_id = (int) $id;
			return ( $post_id > 0 && self::LEAD_POST_TYPE === get_post_type( $post_id ) ) ? $post_id : 0;
		}
		if ( ! is_string( $id ) || ! preg_match( '/^lead_[0-9a-f]{32}$/', $id ) ) {
			return 0;
		}
		$posts = get_posts(
			array(
				'post_type'      => self::LEAD_POST_TYPE,
				'post_status'    => 'any',
				'meta_key'       => '_aca_public_id',
				'meta_value'     => $id,
				'posts_per_page' => 1,
				'fields'         => 'ids',
				'no_found_rows'  => true,
			)
		);
		return empty( $posts ) ? 0 : (int) $posts[0];
	}

	// -----------------------------------------------------------------------------------------
	// Recovery routes for the website (secret required)
	// -----------------------------------------------------------------------------------------

	public static function register_routes() {
		register_rest_route(
			self::NS,
			'/leads',
			array(
				'methods'             => 'GET',
				'callback'            => array( __CLASS__, 'list_leads' ),
				'permission_callback' => array( __CLASS__, 'can_use_routes' ),
				'args'                => array(
					'older_than' => array( 'type' => 'integer', 'default' => 180, 'minimum' => 0, 'maximum' => 86400 ),
					'days'       => array( 'type' => 'integer', 'default' => 7, 'minimum' => 1, 'maximum' => 30 ),
					'env'        => array( 'type' => 'string', 'default' => 'production', 'enum' => array( 'production', 'preview' ) ),
				),
			)
		);
		register_rest_route(
			self::NS,
			'/notified',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'mark_notified' ),
				'permission_callback' => array( __CLASS__, 'can_use_routes' ),
			)
		);
	}

	public static function can_use_routes( $request ) {
		return self::request_has_secret( $request );
	}

	/** Handed-over leads created between `days` days and `older_than` seconds ago, newest first. */
	public static function list_leads( $request ) {
		$older_than = (int) $request->get_param( 'older_than' );
		$env        = self::clean_env( $request->get_param( 'env' ) );
		$days       = (int) $request->get_param( 'days' );
		$posts      = get_posts(
			array(
				'post_type'      => self::LEAD_POST_TYPE,
				'post_status'    => 'any',
				'posts_per_page' => 200,
				'orderby'        => 'date',
				'order'          => 'DESC',
				'no_found_rows'  => true,
				'meta_query'     => array(
					array(
						'key'     => self::META_HANDOFF,
						'compare' => 'EXISTS',
					),
				),
				'date_query'     => array(
					array(
						'column'    => 'post_date_gmt',
						'after'     => gmdate( 'Y-m-d H:i:s', time() - $days * DAY_IN_SECONDS ),
						'before'    => gmdate( 'Y-m-d H:i:s', time() - $older_than ),
						'inclusive' => true,
					),
				),
			)
		);

		$leads = array();
		foreach ( $posts as $post ) {
			if ( self::lead_env( $post->ID ) === $env ) {
				$leads[] = self::lead_for_website( $post );
			}
		}
		return new WP_REST_Response( array( 'leads' => $leads ), 200 );
	}

	/** What the website needs to record and email a lead. */
	public static function lead_for_website( $post ) {
		$post_id = (int) $post->ID;
		$name    = (string) $post->post_title;
		if ( 0 === strcasecmp( $name, 'Anonymous lead' ) ) {
			$name = '';
		}
		$public_id = class_exists( 'ACA_Leads' ) && method_exists( 'ACA_Leads', 'public_id' )
			? ACA_Leads::public_id( $post_id )
			: (string) get_post_meta( $post_id, '_aca_public_id', true );
		$session = (string) get_post_meta( $post_id, '_aca_session_id', true );
		return array(
			'lead_id'          => $public_id,
			'wp_post_id'       => $post_id,
			'env'              => self::lead_env( $post_id ),
			'mode'             => 'form' === get_post_meta( $post_id, '_aca_source', true ) ? 'form' : 'conversation',
			// post_date_gmt is UTC; mysql2date() would read it in the site's timezone
			'created_gmt'      => gmdate( 'c', strtotime( $post->post_date_gmt . ' UTC' ) ),
			'name'             => $name,
			'email'            => (string) get_post_meta( $post_id, '_aca_email', true ),
			'phone'            => (string) get_post_meta( $post_id, '_aca_phone', true ),
			'message'          => (string) get_post_meta( $post_id, '_aca_message', true ),
			'page_url'         => (string) get_post_meta( $post_id, '_aca_page_url', true ),
			'session_id'       => $session,
			'transcript'       => self::transcript( $post, $session ),
			'website_email_id' => (string) get_post_meta( $post_id, self::META_EMAIL, true ),
		);
	}

	/** The conversation: the logged session if there is one, else the transcript saved with the lead. */
	private static function transcript( $post, $session ) {
		$turns = array();
		if ( '' !== $session && class_exists( 'ACA_Conversations' )
			&& method_exists( 'ACA_Conversations', 'find_by_session' ) && method_exists( 'ACA_Conversations', 'parse_messages' ) ) {
			$conversation = ACA_Conversations::find_by_session( $session );
			if ( $conversation && ! empty( $conversation->post_content ) ) {
				$turns = ACA_Conversations::parse_messages( $conversation->post_content );
			}
		}
		if ( empty( $turns ) ) {
			// create_lead() saves "[USER] text" / "[ASSISTANT] text" blocks separated by blank lines
			foreach ( preg_split( '/\n\n(?=\[(?:USER|ASSISTANT)\] )/', (string) $post->post_content ) as $block ) {
				if ( preg_match( '/^\[(USER|ASSISTANT)\] (.*)$/s', trim( $block ), $m ) ) {
					$turns[] = array( 'role' => strtolower( $m[1] ), 'content' => $m[2] );
				}
			}
		}
		$clean = array();
		foreach ( $turns as $turn ) {
			$role = isset( $turn['role'] ) ? strtolower( (string) $turn['role'] ) : '';
			if ( ( 'user' === $role || 'assistant' === $role ) && isset( $turn['content'] ) && '' !== trim( (string) $turn['content'] ) ) {
				$clean[] = array( 'role' => $role, 'content' => (string) $turn['content'] );
			}
		}
		return array_slice( $clean, -40 );
	}

	/** The website emailed a handed-over lead it could not store: remember the Resend id. */
	public static function mark_notified( $request ) {
		$body     = $request->get_json_params();
		$body     = is_array( $body ) ? $body : array();
		$email_id = isset( $body['email_id'] ) && is_string( $body['email_id'] ) ? trim( $body['email_id'] ) : '';
		if ( ! preg_match( '/^[A-Za-z0-9_-]{1,100}$/', $email_id ) ) {
			return new WP_REST_Response( array( 'ok' => false, 'error' => 'email_id is required.' ), 400 );
		}
		$post_id = 0;
		if ( isset( $body['lead_id'] ) ) {
			$post_id = self::find_lead( $body['lead_id'] );
		}
		if ( ! $post_id && isset( $body['wp_post_id'] ) ) {
			$post_id = self::find_lead( $body['wp_post_id'] );
		}
		if ( ! $post_id && isset( $body['lead_id'] ) && is_string( $body['lead_id'] ) && preg_match( '/^wp-(\d+)$/', $body['lead_id'], $m ) ) {
			$post_id = self::find_lead( $m[1] );
		}
		if ( ! $post_id || '' === (string) get_post_meta( $post_id, self::META_HANDOFF, true ) ) {
			return new WP_REST_Response( array( 'ok' => false, 'error' => 'No handed-over lead with that id.' ), 404 );
		}
		update_post_meta( $post_id, self::META_EMAIL, $email_id );
		return new WP_REST_Response( array( 'ok' => true ), 200 );
	}

	// -----------------------------------------------------------------------------------------
	// Settings → Chat Lead Handoff
	// -----------------------------------------------------------------------------------------

	public static function register_setting() {
		register_setting(
			'kc_lead_handoff',
			self::OPTION_SECRET,
			array(
				'type'              => 'string',
				'sanitize_callback' => array( __CLASS__, 'sanitize_secret' ),
				'default'           => '',
			)
		);
	}

	/** Keeps the saved secret when the field is left empty; refuses a short one. */
	public static function sanitize_secret( $value ) {
		$value    = is_string( $value ) ? trim( $value ) : '';
		$previous = get_option( self::OPTION_SECRET, '' );
		if ( '' === $value ) {
			return $previous;
		}
		if ( strlen( $value ) < self::MIN_SECRET || preg_match( '/\s/', $value ) ) {
			add_settings_error( self::OPTION_SECRET, 'short', sprintf( 'The secret must be at least %d characters with no spaces. It was not changed.', self::MIN_SECRET ) );
			return $previous;
		}
		return $value;
	}

	public static function admin_menu() {
		add_options_page( 'Chat Lead Handoff', 'Chat Lead Handoff', 'manage_options', 'kc-lead-handoff', array( __CLASS__, 'render_settings' ) );
	}

	public static function render_settings() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		$from_config = defined( 'KC_LEAD_HANDOFF_SECRET' );
		$secret      = self::secret();
		$usable      = strlen( $secret ) >= self::MIN_SECRET;
		$last        = get_option( self::OPTION_LAST, '' );
		$handed      = get_posts(
			array(
				'post_type'      => self::LEAD_POST_TYPE,
				'post_status'    => 'any',
				'posts_per_page' => -1,
				'fields'         => 'ids',
				'no_found_rows'  => true,
				'meta_query'     => array( array( 'key' => self::META_HANDOFF, 'compare' => 'EXISTS' ) ),
			)
		);
		?>
		<div class="wrap">
			<h1>Chat Lead Handoff</h1>
			<p>When the kosick.com website sends this secret with a chat request, this site does not send the AI Chat Assistant's lead email for that request: the website sends it through Resend. Requests without the secret are not affected. Deactivate this plugin to go back to WordPress sending every lead email.</p>
			<table class="widefat striped" style="max-width:720px">
				<tbody>
					<tr><th scope="row">Secret</th><td><?php echo $usable ? esc_html( sprintf( 'Set (%d characters%s)', strlen( $secret ), $from_config ? ', from wp-config.php' : '' ) ) : '<strong>Not set: the handoff is off and WordPress sends every lead email.</strong>'; ?></td></tr>
					<tr><th scope="row">Leads handed to the website</th><td><?php echo esc_html( (string) count( $handed ) ); ?></td></tr>
					<tr><th scope="row">Last handed over</th><td><?php echo $last ? esc_html( get_date_from_gmt( gmdate( 'Y-m-d H:i:s', strtotime( $last ) ), 'Y-m-d H:i' ) ) : 'Never'; ?></td></tr>
				</tbody>
			</table>
			<?php if ( ! $from_config ) : ?>
				<form method="post" action="options.php">
					<?php settings_fields( 'kc_lead_handoff' ); ?>
					<table class="form-table" role="presentation">
						<tr>
							<th scope="row"><label for="kc_lead_handoff_secret">New secret</label></th>
							<td>
								<input type="password" id="kc_lead_handoff_secret" name="<?php echo esc_attr( self::OPTION_SECRET ); ?>" value="" class="regular-text" autocomplete="new-password">
								<p class="description">The same value as CHAT_LEADS_WP_HANDOFF_SECRET in Vercel, at least <?php echo (int) self::MIN_SECRET; ?> characters. Leave empty to keep the current secret.</p>
							</td>
						</tr>
					</table>
					<?php submit_button( 'Save secret' ); ?>
				</form>
			<?php endif; ?>
		</div>
		<?php
	}
}

KC_Lead_Handoff::init();
